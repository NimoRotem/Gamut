import { and, eq, sql } from 'drizzle-orm'
import { db } from '../../db'
import { chatIntegrations } from '../../db/schema'
import { requireIntegrationReconnect } from '../../agent-integrations/lifecycle'
import { atlassianConfigSchema, parseAtlassianConfig, type AtlassianConfig } from './config-schema'

export async function readAtlassianIntegration(id: string) {
  const row = await db.select().from(chatIntegrations).where(and(eq(chatIntegrations.id, id), eq(chatIntegrations.provider, 'atlassian'))).get()
  if (!row) throw new Error('Atlassian integration not found')
  return { row, config: parseAtlassianConfig(row.config) }
}

/** Conditional writes keep callbacks, reconnects and settings from overwriting one another. */
export async function updateAtlassianConfig(id: string, update: (config: AtlassianConfig) => AtlassianConfig): Promise<AtlassianConfig> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const { row, config } = await readAtlassianIntegration(id)
    const updated = update(config)
    if (updated === config) return config
    const next = atlassianConfigSchema.parse(updated)
    const unique = sql`not exists (select 1 from ${chatIntegrations} as other where other.id <> ${id} and other.provider = 'atlassian'
      and json_extract(case when json_valid(other.config) then other.config else '{}' end, '$.identity.accountId') = ${next.identity.accountId})`
    const changed = await db.update(chatIntegrations).set({ config: JSON.stringify(next), updatedAt: new Date() })
      .where(and(eq(chatIntegrations.id, id), eq(chatIntegrations.config, row.config), unique)).returning({ id: chatIntegrations.id }).get()
    if (changed) return next
  }
  throw new Error('Atlassian configuration changed or this service account already belongs to another integration. Try again with a separate service account for each agent.')
}

export async function revokeAtlassianAuthorization(id: string, version: string | undefined): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const { row, config } = await readAtlassianIntegration(id)
    if (config.authorizationVersion !== version || config.authorizationError) return
    const message = 'Atlassian access was removed or suspended. Reconnect this integration.'
    if (await requireIntegrationReconnect({ integrationId: id, expectedConfig: row.config,
      config: atlassianConfigSchema.parse({ ...config, authorizationError: message }), message })) return
  }
}

