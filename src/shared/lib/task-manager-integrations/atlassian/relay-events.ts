import { z } from 'zod'
import { readSignedRelayBody } from '../../agent-integrations/relay-transport'
import { captureException } from '../../error-reporting'
import type { RelayEvent } from '../../webhook-relay'
import type { TaskEvent } from '../types'
import { jiraWebhookSchema, type JiraAccount, type JiraWebhook } from './api-schema'

/** `unsigned` when the saved secret does not verify the delivery; null when its body is unusable. */
export function readAtlassianWebhook(event: RelayEvent, secret: string, site: string): JiraWebhook | 'unsigned' | null {
  const raw = readSignedRelayBody(event, secret, 'x-hub-signature')?.raw
  if (!raw) return 'unsigned'
  try {
    const parsed = jiraWebhookSchema.parse(JSON.parse(raw.toString('utf8')))
    if ([parsed.issue.self, ...(parsed.comment ? [parsed.comment.self] : [])].some(url => new URL(url).origin !== `https://${site}`)) return null
    return parsed
  } catch (error) {
    // A signed body Jira sent in a shape we no longer parse would otherwise drop every request unnoticed.
    if (error instanceof z.ZodError) captureException(new Error('Unparseable signed Jira webhook'), { tags: { component: 'task-integration', provider: 'atlassian' }, extra: { paths: error.issues.map(issue => issue.path.join('.')) } })
    return null
  }
}
const createdComment = (body: JiraWebhook) => body.webhookEvent === 'comment_created' ? body.comment : undefined
/** The person behind a delivery: a new comment's author, otherwise whoever changed the issue. */
export const jiraRequester = (body: JiraWebhook) => createdComment(body)?.author ?? body.user
export type JiraAction = { type: 'stop'; id: string } | { type: 'event'; event: TaskEvent; requester: JiraAccount }
export function jiraAction(body: JiraWebhook, site: string, accountId: string, followed: boolean): JiraAction | null {
  const comment = createdComment(body)
  const taskId = `${site}/${body.issue.id}`
  const sender = jiraRequester(body)
  if (!sender || sender.accountId === accountId) return null
  if (body.webhookEvent === 'jira:issue_deleted') return { type: 'stop', id: `deletion:${body.issue.id}` }
  const change = body.webhookEvent === 'jira:issue_updated' ? body.changelog?.items.find(item => item.field === 'assignee') : undefined
  if (change?.from === accountId && change.to !== accountId) return { type: 'stop', id: `withdrawal:${body.changelog?.id}` }
  if (sender.accountType !== 'atlassian') return null
  const mentions = (text?: string | null) => !!text?.replace(/\{(code|noformat|quote)[^}]*\}[\s\S]*?\{\1\}/g, ' ').includes(`[~accountid:${accountId}]`)
  const mentioned = mentions(comment?.body)
  // A description mention counts when the issue is created with it or an edit adds it.
  const edit = body.webhookEvent === 'jira:issue_updated' ? body.changelog?.items.find(item => item.field === 'description') : undefined
  const described = !comment && mentions(body.issue.fields.description) && (body.webhookEvent === 'jira:issue_created' || (!!edit && mentions(edit.toText) && !mentions(edit.fromText)))
  const assigned = body.issue.fields.assignee?.accountId === accountId && (change?.to === accountId || body.webhookEvent === 'jira:issue_created')
  const owned = body.issue.fields.assignee?.accountId === accountId
  if (!assigned && !described && !(comment && (mentioned || followed || owned))) return null
  const id = comment ? `comment:${comment.id}` : body.changelog ? `${assigned ? 'assignment' : 'mention'}:${body.changelog.id}` : `created:${body.issue.id}`
  return { type: 'event', requester: sender, event: {
    id: `atlassian:${taskId}:${id}`, taskId, interactionId: body.issue.id, kind: 'invocation',
    trigger: assigned ? 'assigned' : described ? 'mentioned' : mentioned ? 'comment_mention' : 'comment',
    timestamp: new Date(body.timestamp).toISOString(), title: `${body.issue.key}: ${body.issue.fields.summary ?? body.issue.key}`,
    text: comment?.body ?? (assigned ? 'This issue was assigned to you. Review it and carry out the requested work.' : body.issue.fields.description ?? ''),
    sourceCommentId: comment?.id, replyTarget: {}, payload: body,
  } }
}
