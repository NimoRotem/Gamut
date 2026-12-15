import { createHmac } from 'node:crypto'
import type { AtlassianConfig } from './config-schema'
import type { RelayEvent } from '../../webhook-relay'

export const credentials = { site: 'acme.atlassian.net', clientId: 'client', clientSecret: 'client-secret' }
export const configured: AtlassianConfig = { ...credentials, cloudId: '238cc158-8a9b-4eb2-bfe5-347d978abd57',
  identity: { accountId: 'agent-id', displayName: 'Agent' }, authorizationVersion: 'v1',
  mcp: { available: true, checkedAt: Date.now(), tools: [{ name: 'getJiraIssue' }, { name: 'addOrEditJiraIssueComment' }, { name: 'getConfluenceContent' }, { name: 'updateConfluenceContent' }] },
  webhookSecret: 'signing-secret', relay: { endpointId: 'endpoint', url: 'https://relay.test/hooks/endpoint', scope: 'member' } }
export const person = { accountId: 'person-id', accountType: 'atlassian', displayName: 'Person' }
const agent = { accountId: 'agent-id', accountType: 'app', displayName: 'Agent' }
export const issue = { id: '100', key: 'AT-1', self: 'https://acme.atlassian.net/rest/api/2/issue/100',
  fields: { summary: 'Ship it', description: 'Please help', updated: '2026-12-07T12:00:00.000-0800', assignee: null } }
export const comment = { id: '200', self: `${issue.self}/comment/200`, author: person, body: '[~accountid:agent-id] help', created: issue.fields.updated, updated: issue.fields.updated }

// Webhook bodies trimmed from live Jira Cloud deliveries (2026-12-07). A comment event has no `user` and a short issue.
const hookIssue = { id: issue.id, self: issue.self, key: issue.key,
  fields: { summary: issue.fields.summary, issuetype: { name: 'Task' }, project: { key: 'AT' }, assignee: null } }
const assigneeChange = (from: string | null, to: string | null) => ({ field: 'assignee', fieldtype: 'jira', fieldId: 'assignee',
  from, fromString: from && agent.displayName, to, toString: to && agent.displayName, tmpFromAccountId: from, tmpToAccountId: to })
export const body = { timestamp: Date.parse(issue.fields.updated), webhookEvent: 'comment_created', eventType: 'primaryAction',
  comment: { ...comment, updateAuthor: person, jsdPublic: true }, issue: hookIssue }
export const assignment = { timestamp: body.timestamp, webhookEvent: 'jira:issue_updated', issue_event_type_name: 'issue_assigned', user: person,
  issue: { ...issue, fields: { ...issue.fields, description: null, assignee: agent } },
  changelog: { id: '300', items: [assigneeChange(null, agent.accountId)] } }
export const creation = { ...assignment, webhookEvent: 'jira:issue_created', issue_event_type_name: 'issue_created',
  changelog: { id: '302', items: [assigneeChange(null, agent.accountId), { field: 'Status', fieldtype: 'jira', fieldId: 'status', from: null, fromString: null, to: '10000', toString: 'To Do' }] } }
export const withdrawal = { ...assignment, issue: { ...assignment.issue, fields: { ...assignment.issue.fields, assignee: null } },
  changelog: { id: '301', items: [assigneeChange(agent.accountId, null)] } }
export function delivery(payload: object = body, id = 'delivery', secret = configured.webhookSecret!): RelayEvent {
  const raw = JSON.stringify(payload)
  return { id, endpointId: 'endpoint', type: 'CUSTOM_WEBHOOK', createdAt: issue.fields.updated,
    payload: { kind: 'event', verified: false, body: raw, body_encoding: 'utf8',
      headers: { 'x-hub-signature': `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}` } } }
}
