import { scheduler } from 'node:timers/promises'
import type { Subscription } from '@shared/lib/app-state'
import { background } from '@shared/lib/background'
import { captureException } from '@shared/lib/error-reporting'
import { interestChannel, interestSchema } from '@shared/lib/presence/presence-interest'
import { presenceMoves } from '@shared/lib/presence/presence-store'
import { authorizedPresenceMovers } from '@shared/lib/presence/presence-audience'
import { PRESENCE_CHANGED_EVENT, presenceChangedEventSchema, type PresenceMove } from '@shared/lib/presence/presence-schema'
import { isAuthMode } from '@shared/lib/auth/mode'
import {
  agentFeedChannel,
  globalFeed,
  tenantFeedChannel,
  userFeedChannel,
  type GlobalFeedEvent,
} from '@shared/lib/notifications/global-feed'
import { isCollaborationEvent } from '@shared/lib/services/collaboration-events'
import { getAccessibleAgentSlugs } from '@shared/lib/services/notification-service'
import { createAgentAccessGate } from './agent-access-gate'

/**
 * One notifications stream's view of the global feed: the channels its user
 * may see, followed through AppState, with every event judged again here.
 *
 * In auth mode a stream follows the tenant's channel, its user's own channel
 * and the channel of each agent the user can access. The access gate loads
 * those agents when the stream opens, again when a hint says they may have
 * changed (a membership change, a new agent on the user's channel) and on its
 * period; each load first follows the agents it found and leaves the ones it
 * did not, so a revoked agent's channel is left and a new one's followed.
 * Events still pass the gate and the recipient check: a follow is routing,
 * never the access decision.
 *
 * In local mode there is one principal and every event is on the tenant's
 * channel, so a stream follows that alone.
 *
 * Resolves once the stream follows its channels (in auth mode, after the
 * first load), so events published from then on reach it.
 */
export async function openNotificationsFeed(options: {
  user: { id: string } | undefined
  sessionId: string | null
  tabId?: string
  deliver: (event: GlobalFeedEvent) => void
  /** Ends every subscription, also one still being set up when it aborts. */
  signal: AbortSignal
  /** The user's agents could not be loaded or followed: end the stream so the client reconnects with a fresh load. */
  onLoadError: () => void
}): Promise<void> {
  const { user, sessionId, deliver, signal } = options
  // Without a user (auth mode always has one behind Authenticated) nothing
  // names who the stream is for, so it carries only what is for everyone.
  if (!isAuthMode() || !user) {
    await globalFeed.subscribe([tenantFeedChannel()], deliver, { signal })
    return
  }
  const userId = user.id

  // A tab that misses a heartbeat receives the ordinary location-free hint.
  // Keep following both channels so navigation never creates a gap in delivery.
  // Clients that do not identify a tab use only the original agent channel.
  const control = sessionId && options.tabId ? interestChannel(userId, sessionId, options.tabId) : null
  let interest: ReturnType<typeof interestSchema.parse> | undefined
  const watching = (slug: string) => interest?.agent === slug && interest.until > Date.now()
  const plain = (agentSlug: string) => deliver({ type: PRESENCE_CHANGED_EVENT, agentSlug })
  type MoveQueue = { moves: PresenceMove[] | null }
  const pendingMoves = new Map<string, MoveQueue>()
  // The agent channels followed, by slug. Changed only by the gate's loads,
  // which run one at a time.
  const following = new Map<string, Promise<Subscription>>()
  const follow = async (slugs: readonly string[]): Promise<void> => {
    const wanted = new Set(slugs)
    const changes: Promise<unknown>[] = []
    for (const [slug, subscription] of following) {
      if (wanted.has(slug)) continue
      pendingMoves.delete(slug)
      following.delete(slug)
      changes.push(subscription.then((ended) => ended.unsubscribe()))
    }
    for (const slug of wanted) {
      if (following.has(slug)) continue
      const channels = control ? [agentFeedChannel(slug), presenceMoves.channel(slug)] : [agentFeedChannel(slug)]
      const subscription = globalFeed.subscribe(channels, onEvent, { signal })
      following.set(slug, subscription)
      changes.push(subscription)
    }
    await Promise.all(changes)
  }

  // The access gate caches grants. A lost notice must not expose a location.
  // Check moves arriving together in one query per stream and agent. While
  // it runs, later moves wait for a fresh check, never the earlier result.
  function sendMoves(agentSlug: string, move: PresenceMove) {
    if (!sessionId) return
    const pending = pendingMoves.get(agentSlug)
    if (pending) {
      // Keep the slot while a lookup is in flight. On overflow discard
      // its result and cover all subsequent moves with one trailing hint.
      if (pending.moves?.length === 64) pending.moves = null
      else pending.moves?.push(move)
      return
    }
    const queue: MoveQueue = { moves: [move] }
    pendingMoves.set(agentSlug, queue)
    const current = () => !signal.aborted && pendingMoves.get(agentSlug) === queue
    background(async () => {
      try {
        // A short wait within this stream collects simultaneous reports
        // across requests. Nothing is shared between readers or agents.
        await scheduler.wait(100)
        while (current() && queue.moves?.length) {
          if (!watching(agentSlug)) return plain(agentSlug)
          const batch = queue.moves.splice(0)
          let allowed: Set<string>
          try {
            allowed = await authorizedPresenceMovers(agentSlug, userId, sessionId, batch.map(entry => entry.userId))
          } catch (error) {
            // Like overflow, a failed check needs one fresh read for the whole queue.
            queue.moves = null
            captureException(error, { tags: { service: 'presence.authorize-moves' } })
            return
          }
          if (!current() || !queue.moves) return
          if (!watching(agentSlug)) return plain(agentSlug)
          for (const entry of batch) {
            if (allowed.has(entry.userId)) deliver({ type: PRESENCE_CHANGED_EVENT, agentSlug, move: entry })
          }
        }
      } finally {
        if (current()) {
          pendingMoves.delete(agentSlug)
          if (!queue.moves) gate.push({ type: PRESENCE_CHANGED_EVENT, agentSlug })
        }
      }
    }, { name: 'presence.authorize-moves' })
  }

  const gate = createAgentAccessGate({
    load: async () => {
      const slugs = await getAccessibleAgentSlugs(userId)
      await follow(slugs)
      return slugs
    },
    deliver(event) {
      if (event.type !== PRESENCE_CHANGED_EVENT) return deliver(event)
      if (control && event.legacyOnly === 'state') return
      const parsed = presenceChangedEventSchema.safeParse(event)
      if (!parsed.success) return
      const { agentSlug, move } = parsed.data
      if (!move) return deliver(parsed.data)
      if (!watching(agentSlug)) return plain(agentSlug)
      sendMoves(agentSlug, move)
    },
    onLoadError: (error) => {
      // Without the list nothing about an agent can be judged; the
      // client reconnects and the next stream loads it again.
      console.error('Failed to load accessible agents for the notifications stream:', error)
      options.onLoadError()
    },
  })
  if (signal.aborted) gate.dispose()
  else signal.addEventListener('abort', () => gate.dispose(), { once: true })

  function onEvent(event: GlobalFeedEvent): void {
    if (event.type === 'presence_interest') {
      const next = interestSchema.safeParse(event).data
      if (!control || !next || next.sequence <= (interest?.sequence ?? -1)) return
      const old = interest?.agent
      interest = next
      // Preserve a pending invalidation if a move was already being checked.
      if (old && !watching(old) && pendingMoves.delete(old)) plain(old)
      return
    }
    // A targeted frame goes to its recipient alone.
    if (event.recipientUserId !== undefined && event.recipientUserId !== userId) return
    if (isCollaborationEvent(event)) {
      // It can grant or revoke this user's access, and a user who lost access
      // must still hear of it, so it skips the gate and reloads it.
      if (event.agentSlug) pendingMoves.delete(event.agentSlug)
      gate.refresh()
      deliver(event)
      return
    }
    gate.push(event)
  }

  await Promise.all([
    globalFeed.subscribe([tenantFeedChannel(), userFeedChannel(userId), ...(control ? [control] : [])], onEvent, { signal }),
    gate.ready,
  ])
}
