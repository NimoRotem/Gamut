import { expect, it, vi } from 'vitest'
vi.mock('../../error-reporting', () => ({ captureException: vi.fn() }))
import { captureException } from '../../error-reporting'
import { jiraAction, readAtlassianWebhook } from './relay-events'
import type { JiraWebhook } from './api-schema'
import { body, comment, configured, delivery, assignment, creation, withdrawal, person } from './test-fixtures'
const action = (input: JiraWebhook = body, followed = false) => jiraAction(input, configured.site, configured.identity.accountId, followed)
it('checks the exact signature bytes', () => {
  expect(readAtlassianWebhook(delivery(body, 'id'), configured.webhookSecret!, configured.site)).toMatchObject({ webhookEvent: body.webhookEvent, comment, issue: { key: body.issue.key } })
  const forged = delivery(body, 'id', 'wrong')
  Object.assign(forged.payload!, { verified: true })
  expect(readAtlassianWebhook(forged, configured.webhookSecret!, configured.site)).toBe('unsigned')
})
it('reports a signed body that no longer parses, without its content', () => {
  expect(readAtlassianWebhook(delivery({ ...body, issue: { ...body.issue, key: 'not a key' } }), configured.webhookSecret!, configured.site)).toBeNull()
  expect(captureException).toHaveBeenCalledWith(expect.objectContaining({ message: 'Unparseable signed Jira webhook' }), expect.objectContaining({ extra: { paths: ['issue.key'] } }))
})
it('drops issue or comment URLs belonging to another site', () => {
  for (const input of [{ ...body, issue: { ...body.issue, self: 'https://other.atlassian.net/rest/api/2/issue/100' } }, { ...body, comment: { ...comment, self: 'https://other.atlassian.net/comment/200' } }]) {
    expect(readAtlassianWebhook(delivery(input), configured.webhookSecret!, configured.site)).toBeNull()
  }
})
it('recognizes exact mentions and follows new comments in an existing session or on an issue assigned to the agent', () => {
  expect(action()).toMatchObject({ type: 'event', event: { taskId: 'acme.atlassian.net/100', trigger: 'comment_mention', sourceCommentId: '200' } })
  const reply = { ...body, comment: { ...comment, body: '[~accountid:agent-id-other] also do this' } }
  expect(action(reply)).toBeNull()
  expect(action({ ...body, comment: { ...comment, body: '{code}[~accountid:agent-id] in a snippet{code}' } })).toBeNull()
  expect(action({ ...body, comment: { ...comment, body: '[~accountid:agent-{code}x{code}id]' } })).toBeNull()
  expect(action(reply, true)).toMatchObject({ event: { trigger: 'comment' } })
  expect(action({ ...reply, issue: assignment.issue })).toMatchObject({ event: { trigger: 'comment' } })
  expect(action({ ...reply, webhookEvent: 'comment_updated' }, true)).toBeNull()
})
it.each(['app', 'customer', undefined])('drops non-person and missing sender types (%s)', accountType => {
  expect(action({ ...body, comment: { ...comment, author: { ...person, accountType } } }, true)).toBeNull()
  expect(jiraAction({ ...assignment, user: { ...person, accountType } }, configured.site, 'agent-id', false)).toBeNull()
})
it('starts on assignment and creation with assignee, but not a stale assignment', () => {
  expect(jiraAction(assignment, configured.site, 'agent-id', false)).toMatchObject({ event: { trigger: 'assigned' } })
  expect(jiraAction(creation, configured.site, 'agent-id', false)).toMatchObject({ event: { trigger: 'assigned' } })
  expect(jiraAction({ ...assignment, issue: withdrawal.issue }, configured.site, 'agent-id', false)).toBeNull()
})
it('starts on a description mention when an issue is created with it or an edit adds it', () => {
  const tag = '[~accountid:agent-id] draft notes'
  const created = { ...creation, issue: { ...creation.issue, fields: { ...creation.issue.fields, assignee: null, description: tag } } }
  expect(jiraAction(created, configured.site, 'agent-id', false)).toMatchObject({ event: { trigger: 'mentioned', text: tag } })
  // Through the parser: Jira's fromString/toString must not resolve to Object.prototype.toString when absent.
  const edited = (from?: string) => {
    const parsed = readAtlassianWebhook(delivery({ ...created, webhookEvent: 'jira:issue_updated', changelog: { id: '303', items: [{ field: 'status' }, { field: 'description', ...(from === undefined ? {} : { fromString: from }), toString: tag }] } }), configured.webhookSecret!, configured.site)
    if (!parsed || parsed === 'unsigned') throw new Error('Expected a parsed webhook')
    return parsed
  }
  expect(jiraAction(edited(), configured.site, 'agent-id', false)).toMatchObject({ event: { trigger: 'mentioned', id: 'atlassian:acme.atlassian.net/100:mention:303' } })
  expect(jiraAction(edited(tag), configured.site, 'agent-id', false)).toBeNull()
  // Read back after someone removed the mention again.
  const removed = edited()
  expect(jiraAction({ ...removed, issue: { ...removed.issue, fields: { ...removed.issue.fields, description: 'draft notes' } } }, configured.site, 'agent-id', false)).toBeNull()
})
it('accepts the numeric changelog ID Jira documents', () => {
  const parsed = readAtlassianWebhook(delivery({ ...withdrawal, changelog: { ...withdrawal.changelog, id: 301 } }), configured.webhookSecret!, configured.site)
  if (!parsed || parsed === 'unsigned') throw new Error('Expected a parsed webhook')
  expect(parsed.changelog?.id).toBe('301')
  expect(jiraAction(parsed, configured.site, 'agent-id', false)).toEqual({ type: 'stop', id: 'withdrawal:301' })
})
it('stops when someone else deletes the issue', () => {
  expect(jiraAction({ ...assignment, webhookEvent: 'jira:issue_deleted' }, configured.site, 'agent-id', false)).toEqual({ type: 'stop', id: 'deletion:100' })
  expect(jiraAction({ ...assignment, webhookEvent: 'jira:issue_deleted', user: { accountId: 'agent-id', accountType: 'app' } }, configured.site, 'agent-id', false)).toBeNull()
})
it('allows a human or automation withdrawal but never an agent’s own event or issue close', () => {
  for (const accountType of ['atlassian', 'app', undefined]) {
    expect(jiraAction({ ...withdrawal, user: { ...person, accountType } }, configured.site, 'agent-id', false)).toMatchObject({ type: 'stop', id: 'withdrawal:301' })
  }
  expect(jiraAction({ ...withdrawal, user: { accountId: 'agent-id', accountType: 'app' } }, configured.site, 'agent-id', true)).toBeNull()
  expect(action({ ...body, comment: { ...comment, author: { accountId: 'agent-id', accountType: 'atlassian' } } }, true)).toBeNull()
  expect(jiraAction({ ...assignment, changelog: { id: 'close', items: [{ field: 'status', from: 'open', to: 'closed' }] } }, configured.site, 'agent-id', true)).toBeNull()
})
