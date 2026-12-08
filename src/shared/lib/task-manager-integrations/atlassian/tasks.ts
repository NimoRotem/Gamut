import type { TaskSnapshot } from '../types'
import { AtlassianClient } from './client'
import { jiraCommentsSchema, jiraIssueSchema, jiraCreatedSchema } from './api-schema'
import { readAtlassianIntegration } from './store'

export function jiraIssuePath(taskId: string, site: string): string {
  const prefix = `${site}/`
  const id = taskId.slice(prefix.length)
  if (!taskId.startsWith(prefix) || !/^\d+$/.test(id)) throw new Error('Invalid Jira issue identifier')
  return `/2/issue/${id}`
}
export class AtlassianTasks {
  constructor(private readonly client: AtlassianClient) {}
  private async path(taskId: string) { return jiraIssuePath(taskId, (await readAtlassianIntegration(this.client.integrationId)).config.site) }
  async snapshot(taskId: string): Promise<TaskSnapshot> {
    const path = await this.path(taskId)
    const issue = await this.client.request(path, jiraIssueSchema)
    const history = await this.client.request(`${path}/comment?maxResults=100&orderBy=-created`, jiraCommentsSchema)
    return { id: taskId, identifier: issue.key, title: issue.fields.summary, description: issue.fields.description ?? '',
      url: `https://${taskId.split('/')[0]}/browse/${issue.key}`, updatedAt: issue.fields.updated,
      properties: { status: issue.fields.status?.name }, attachments: [], truncated: history.total > history.comments.length,
      comments: history.comments.toReversed().map(comment => ({ id: comment.id, body: comment.body, author: comment.author.displayName ?? comment.author.accountId, createdAt: comment.created })) }
  }
  async publish(taskId: string, body: string): Promise<void> {
    await this.client.request(`${await this.path(taskId)}/comment`, jiraCreatedSchema, { body })
  }
}
