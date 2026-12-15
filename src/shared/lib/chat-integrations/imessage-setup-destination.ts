import { createHash } from 'node:crypto'
import { and, eq, sql } from 'drizzle-orm'
import { db } from '../db'
import { chatIntegrations } from '../db/schema'
import type { AgentIntegrationRecord } from '../agent-integrations/types'
import { imessageConfigSchema, imessageSetupDestinationSchema, type IMessageConfig } from './config-schema'

function credentialFingerprint(config: IMessageConfig): string {
  return createHash('sha256').update(JSON.stringify([config.gatewayUrl, config.phoneNumber, config.token])).digest('hex')
}

/** A credential edit racing setup must not attach the old phone's chat to the new installation. */
export async function saveIMessageSetupDestination(integrationId: string, config: IMessageConfig, chatId: string): Promise<void> {
  const data = imessageSetupDestinationSchema.parse({ chatId, credentialFingerprint: credentialFingerprint(config) })
  await db.update(chatIntegrations).set({ providerData: JSON.stringify(data) }).where(and(
    eq(chatIntegrations.id, integrationId),
    eq(chatIntegrations.provider, 'imessage'),
    eq(sql`json_extract(${chatIntegrations.config}, '$.gatewayUrl')`, config.gatewayUrl),
    eq(sql`json_extract(${chatIntegrations.config}, '$.phoneNumber')`, config.phoneNumber),
    eq(sql`json_extract(${chatIntegrations.config}, '$.token')`, config.token),
  )).run()
}

export function getIMessageSetupDestination(integration: AgentIntegrationRecord, config: IMessageConfig): string | null {
  if (!integration.providerData) return null
  try {
    const stored = imessageConfigSchema.parse(JSON.parse(integration.config))
    const destination = imessageSetupDestinationSchema.parse(JSON.parse(integration.providerData))
    return destination.credentialFingerprint === credentialFingerprint(stored)
      && destination.credentialFingerprint === credentialFingerprint(config) ? destination.chatId : null
  } catch {
    return null
  }
}
