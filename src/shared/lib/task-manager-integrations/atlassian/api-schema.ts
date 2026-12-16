import { z } from 'zod'

export const atlassianTokenSchema = z.object({ access_token: z.string().min(1), expires_in: z.number().positive(), scope: z.string().optional() })
export const atlassianTenantSchema = z.object({ cloudId: z.uuid() })
export const jiraAccountSchema = z.object({ accountId: z.string(), accountType: z.string().optional(), displayName: z.string().optional() })
export const jiraIssueSchema = z.object({
  id: z.string(), key: z.string().regex(/^[A-Z][A-Z0-9_]*-\d+$/), self: z.url(),
  fields: z.object({ summary: z.string(), description: z.string().nullable().optional(), updated: z.string(),
    assignee: jiraAccountSchema.nullable().optional(), status: z.object({ name: z.string() }).optional() }),
})
export const jiraCommentSchema = z.object({ id: z.string(), self: z.url(), body: z.string(), author: jiraAccountSchema, created: z.string(), updated: z.string() })
export const jiraCommentsSchema = z.object({ comments: z.array(jiraCommentSchema), total: z.number() })
export const jiraCreatedSchema = z.object({ id: z.string() })
export const jiraWebhookSchema = z.object({
  webhookEvent: z.string(), timestamp: z.number().int().nonnegative(),
  issue: jiraIssueSchema.extend({ fields: jiraIssueSchema.shape.fields.pick({ summary: true, description: true, assignee: true }).partial() }),
  comment: jiraCommentSchema.optional(), user: jiraAccountSchema.optional(),
  changelog: z.object({ id: z.union([z.string(), z.number()]).transform(String), items: z.array(z.preprocess(
    // Jira names these after Object.prototype.toString; copy only own keys so an absent one is never the inherited function.
    item => item && typeof item === 'object' ? { ...item, fromText: Object.getOwnPropertyDescriptor(item, 'fromString')?.value, toText: Object.getOwnPropertyDescriptor(item, 'toString')?.value } : item,
    z.object({ field: z.string(), from: z.string().nullable().optional(), to: z.string().nullable().optional(), fromText: z.string().nullable().optional(), toText: z.string().nullable().optional() }))) }).optional(),
})
export type JiraWebhook = z.infer<typeof jiraWebhookSchema>
export type JiraAccount = z.infer<typeof jiraAccountSchema>
