import { z } from 'zod'
import { integrationRelayConfigShape } from '../../agent-integrations/transport'
import { integrationMcpToolsSchema } from '../../mcp/connection-schema'

export const ATLASSIAN_MCP_URL = 'https://mcp.atlassian.com/v2/mcp'
export const ATLASSIAN_SCOPES = [
  'read:me', 'read:account', 'read:jira-user', 'read:jira-work', 'write:jira-work',
  'read:confluence-content.all', 'write:confluence-content', 'read:page:confluence',
  'read:comment:confluence', 'write:comment:confluence',
  'read:jira:agent-interface', 'write:jira:agent-interface', 'search:jira:agent-interface',
  'read:confluence:agent-interface', 'write:confluence:agent-interface', 'search:confluence:agent-interface', 'search:rovo:agent-interface',
] as const
export const JIRA_REPLY_TOOL = 'addOrEditJiraIssueComment'
export const canReply = (tools: readonly { name: string }[]) => tools.some(tool => tool.name === JIRA_REPLY_TOOL)
/** Rovo lists a permission group's primary tools only when the organization allows it, so these show Jira read, Jira reply, Confluence read and Confluence edit. */
export const ATLASSIAN_REQUIRED_TOOLS = ['getJiraIssue', JIRA_REPLY_TOOL, 'getConfluenceContent', 'updateConfluenceContent'] as const
export const atlassianSiteSchema = z.string().trim().toLowerCase().regex(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.atlassian\.net$/, 'Enter a site such as acme.atlassian.net')
export const atlassianSetupInputSchema = z.object({
  site: atlassianSiteSchema, clientId: z.string().trim().min(1).max(256), clientSecret: z.string().trim().min(1).max(1024),
}).strict()
export const atlassianSettingsInputSchema = z.object({
  settings: z.object({ webhooks: z.boolean().optional(), webhookSecret: z.string().trim().min(1).max(1024).optional(), credentials: atlassianSetupInputSchema.optional() }).strict().optional(),
}).loose()
export const atlassianConfigSchema = atlassianSetupInputSchema.extend({
  cloudId: z.uuid(), identity: z.object({ accountId: z.string().min(1), displayName: z.string() }),
  authorizationVersion: z.string(), authorizationError: z.string().optional(),
  ...integrationRelayConfigShape,
  webhookSecret: z.string().min(1).optional(), webhookSecretStatus: z.enum(['verified', 'rejected']).optional(),
  mcp: z.object({ available: z.boolean(), checkedAt: z.number(), tools: integrationMcpToolsSchema }),
})
export type AtlassianConfig = z.infer<typeof atlassianConfigSchema>
export function parseAtlassianConfig(json: string): AtlassianConfig {
  try { return atlassianConfigSchema.parse(JSON.parse(json)) }
  catch { throw new Error('Invalid stored Atlassian integration configuration') }
}
