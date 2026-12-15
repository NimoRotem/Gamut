import { and, desc, eq, isNull, like, max } from 'drizzle-orm'
import { db } from '@shared/lib/db'
import { chatIntegrationSessions, slackThreadState } from '@shared/lib/db/schema'
import { slackThreadEntries, type SlackThreadEntry } from './slack-thread-state-schema'

export const MAX_TRACKED_SLACK_THREADS = 1000

export interface SlackThreadStateStore {
  /** Oldest to newest, for the authenticated bot within this installation. */
  load(botUserId: string): Promise<readonly SlackThreadEntry[]>
  save(botUserId: string, threads: readonly SlackThreadEntry[]): Promise<void>
}

/** Each installed integration gets its own state; deleting it cascades here. */
export function createSlackThreadStateStore(integrationId: string): SlackThreadStateStore {
  const save: SlackThreadStateStore['save'] = async (botUserId, threads) => {
    const activeThreads = slackThreadEntries.parse(threads.slice(-MAX_TRACKED_SLACK_THREADS))
    await db.insert(slackThreadState).values({ integrationId, botUserId, activeThreads })
      .onConflictDoUpdate({ target: slackThreadState.integrationId, set: { botUserId, activeThreads } })
      .run()
  }

  return {
    save,
    async load(botUserId) {
      const state = await db.select().from(slackThreadState)
        .where(eq(slackThreadState.integrationId, integrationId)).get()
      if (state?.botUserId === botUserId) return slackThreadEntries.parse(state.activeThreads)

      // Upgrade existing per-thread sessions once. Shared-session mode never
      // stored thread anchors, so those threads are remembered when next joined.
      // A replacement bot must not inherit the previous bot's participation.
      const threads = state ? [] : (await db.select({ threadKey: chatIntegrationSessions.externalChatId })
        .from(chatIntegrationSessions)
        .where(and(
          eq(chatIntegrationSessions.integrationId, integrationId),
          isNull(chatIntegrationSessions.archivedAt),
          like(chatIntegrationSessions.externalChatId, '%|%'),
        ))
        .groupBy(chatIntegrationSessions.externalChatId)
        .orderBy(desc(max(chatIntegrationSessions.updatedAt)))
        .limit(MAX_TRACKED_SLACK_THREADS)
        .all())
        .reverse()
        .map(row => row.threadKey)
      // Also save an empty result: later connects must not resurrect evicted or
      // replaced-bot entries by re-reading old session mappings.
      await save(botUserId, threads)
      return threads
    },
  }
}
