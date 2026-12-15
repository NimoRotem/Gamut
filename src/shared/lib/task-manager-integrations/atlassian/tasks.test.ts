import { expect, it, vi } from 'vitest'
vi.mock('./store', () => ({ readAtlassianIntegration: async () => ({ config: { site: 'acme.atlassian.net' } }) }))
import { AtlassianClient } from './client'
import { AtlassianTasks, jiraIssuePath } from './tasks'
import { issue, comment } from './test-fixtures'
it('hydrates wiki text and bounded discussion and posts host notices through Jira v2', async () => {
  const client = new AtlassianClient('integration')
  const request = vi.spyOn(client, 'request').mockResolvedValueOnce(issue).mockResolvedValueOnce({ comments: [{ ...comment, id: '201', body: 'newer' }, comment], total: 3 }).mockResolvedValueOnce({ id: 'notice' })
  const tasks = new AtlassianTasks(client)
  expect(await tasks.snapshot('acme.atlassian.net/100')).toMatchObject({ identifier: 'AT-1', description: 'Please help', truncated: true, comments: [{ body: comment.body }, { body: 'newer' }] })
  await tasks.publish('acme.atlassian.net/100', 'Unable to start')
  expect(request.mock.calls.map(([path]) => path)).toEqual(['/2/issue/100', '/2/issue/100/comment?maxResults=100&orderBy=-created', '/2/issue/100/comment'])
  expect(request.mock.calls[2][2]).toEqual({ body: 'Unable to start' })
  expect(() => jiraIssuePath('other.atlassian.net/100', 'acme.atlassian.net')).toThrow('identifier')
  expect(() => jiraIssuePath('acme.atlassian.net/../myself', 'acme.atlassian.net')).toThrow('identifier')
})
