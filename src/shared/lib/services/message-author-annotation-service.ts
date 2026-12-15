/**
 * Message authors and integration cards, including receipts for outbound sends.
 * Older receipts can also use the session's integration mapping.
 *
 * The statement binds a fixed number of parameters however many messages the
 * response holds. The ids travel as one JSON array read with `json_each`, not
 * as an `IN (?, ?, …)` list: Cloudflare D1 allows 100 bound parameters per
 * statement and a page holds up to 500 messages.
 */

import { and, eq } from 'drizzle-orm'
import { db } from '@shared/lib/db'
import { inList } from '@shared/lib/db/bound-parameters'
import { agents, messageAuthor, user } from '@shared/lib/db/schema'
import { agentAvatarSchema } from '@shared/lib/types/agent-avatar'
import { integrationMessageDisplaySchema, type IntegrationMessageDisplay } from '@shared/lib/agent-integrations/message-display-schema'
import { toUserProfile, userProfileFields } from '@shared/lib/services/user-profile-service'
import type { TranscriptSender } from '@shared/lib/services/x-agent-transcript-schema'
import type { TransformedItem } from '@shared/lib/utils/message-transform'
import type { ApiOutboundChatMessage } from '@shared/lib/types/api'
import { getSessionWithIntegration } from './agent-integration-session-service'
import { captureException } from '@shared/lib/error-reporting'

function parseDisplay(json: string | null): IntegrationMessageDisplay | null {
  if (!json) return null
  try {
    const parsed = integrationMessageDisplaySchema.safeParse(JSON.parse(json))
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

/**
 * The one read: the session's author rows, each with its user's profile
 * fields. `ids` narrows it to those messages; it is bound as one parameter.
 * Exported for the test that pins the parameter count.
 */
export function messageAuthorsQuery(agentSlug: string, sessionId: string, ids: readonly string[] | null) {
  return db
    .select({
      id: messageAuthor.id,
      authorAgentSlug: messageAuthor.authorAgentSlug,
      agent: { name: agents.name, color: agents.avatarColor, shape: agents.avatarShape },
      integrationId: messageAuthor.integrationId,
      display: messageAuthor.display,
      profile: userProfileFields(),
    })
    .from(messageAuthor)
    .leftJoin(user, eq(user.id, messageAuthor.userId))
    .leftJoin(agents, eq(agents.slug, messageAuthor.authorAgentSlug))
    .where(and(
      eq(messageAuthor.agentSlug, agentSlug),
      eq(messageAuthor.sessionId, sessionId),
      ids ? inList(messageAuthor.id, ids) : undefined,
    ))
}

type UserItem = Extract<TransformedItem, { type: 'user' | 'assistant' }>

export interface AnnotateMessageAuthorsOptions {
  /** Attach the person or agent that sent the message (auth mode). */
  senders: boolean
  /**
   * Which rows to read. `items` (the default) reads the rows of the messages
   * in hand, so a delta of three messages reads three rows. `session` reads
   * the session's rows with no id list, for a response that is the whole
   * transcript.
   */
  scope?: 'items' | 'session'
}

/**
 * Attach the sender recorded for this recipient and transcript. A full import
 * can carry the same session and message IDs into another agent's workspace.
 */
export async function annotateMessageAuthors(
  agentSlug: string,
  sessionId: string,
  items: readonly (TransformedItem | null | undefined)[],
  options: AnnotateMessageAuthorsOptions,
): Promise<void> {
  const authored = items.filter((item): item is UserItem | ApiOutboundChatMessage =>
    item?.type === 'user' || item?.type === 'outbound_chat_message')
  if (authored.length === 0) return

  const rows = await messageAuthorsQuery(agentSlug, sessionId, options.scope === 'session' ? null : authored.map(item => item.id)).all()

  const byId = new Map(rows.map(row => [row.id, row]))
  const olderReceipts: ApiOutboundChatMessage[] = []
  for (const item of authored) {
    const row = byId.get(item.id)
    if (item.type === 'outbound_chat_message') {
      const display = parseDisplay(row?.display ?? null)
      if (display?.direction === 'sent') item.integration = display
      else if (!row && !item.forked) olderReceipts.push(item)
      continue
    }
    if (!row) continue
    if (row.integrationId !== null) {
      const display = parseDisplay(row.display)
      if (display && display.direction !== 'sent') item.integration = display
    } else if (options.senders && row.authorAgentSlug) {
      const avatar = row.agent && agentAvatarSchema.safeParse({ color: row.agent.color, shape: row.agent.shape }).data
      item.agentSender = { slug: row.authorAgentSlug, name: row.agent?.name ?? row.authorAgentSlug, avatar: avatar ?? null }
    } else if (options.senders && row.profile) {
      item.sender = toUserProfile(row.profile)
    }
  }

  // Old receipts only named the chat in the host's session mapping. Resolve it
  // once for the page, including archived chats. A fork can contain another chat's history.
  if (!olderReceipts.length) return
  try {
    const mapping = await getSessionWithIntegration(agentSlug, sessionId)
    if (!mapping) return
    const { sentMessageDisplay } = await import('@shared/lib/agent-integrations/sent-message-display')
    const display = integrationMessageDisplaySchema.parse(await sentMessageDisplay(mapping.integration, {
      externalId: mapping.session.externalChatId, title: mapping.session.displayName,
    }))
    for (const receipt of olderReceipts) receipt.integration = display
  } catch (error) {
    captureException(error, { tags: { component: 'agent-integration', operation: 'resolve-outbound-display' }, level: 'warning' })
  }
}

/** Each line's recorded sender as another agent sees it: no email, picture or integration card. */
export async function transcriptSenders(
  agentSlug: string,
  sessionId: string,
  ids: readonly string[],
): Promise<Map<string, TranscriptSender>> {
  const senders = new Map<string, TranscriptSender>()
  if (ids.length === 0) return senders
  for (const row of await messageAuthorsQuery(agentSlug, sessionId, ids).all()) {
    if (row.integrationId !== null) {
      const display = parseDisplay(row.display)
      if (display) senders.set(row.id, { kind: 'integration', provider: display.integration.provider })
    } else if (row.authorAgentSlug) {
      senders.set(row.id, { kind: 'agent', slug: row.authorAgentSlug })
    } else if (row.profile) {
      senders.set(row.id, { kind: 'person', id: row.profile.id, name: row.profile.name })
    }
  }
  return senders
}
