import { Hono, type Context } from 'hono'
import { z } from 'zod'
import { getSettings } from '@shared/lib/config/settings'
import { getCurrentUserId } from '@shared/lib/auth/config'
import { logAuditEvent } from '@shared/lib/services/audit-log-service'
import { buildSettingsAuditDetails } from '@shared/lib/services/settings-audit'
import { saveVoiceConnection, voiceConnectionView, voiceConnectionViews, voiceModelStore } from '@shared/lib/voice/connections'
import type { VoiceConnectionsResponse } from '@shared/lib/voice/connection-types'
import { VoiceProviderError } from '@shared/lib/voice/provider-error'
import { VOICE_PROVIDERS } from '@shared/lib/voice/provider-types'
import { Authenticated, IsAdmin } from '../middleware/auth'

/**
 * Settings → Voice's connections: deployment-wide, so admins only. Members
 * read what they need (which roles are on, the voices) from `/api/voice/configured`.
 */
const voiceConnections = new Hono()
voiceConnections.use('*', Authenticated(), IsAdmin())

const connectionId = z.enum(VOICE_PROVIDERS)

voiceConnections.get('/', async (c) => {
  c.header('Cache-Control', 'no-store')
  return c.json({ connections: await voiceConnectionViews(await getSettings()) } satisfies VoiceConnectionsResponse)
})

// One save per connection: its provider checks the fields it takes (a new key
// is tried with the vendor) before anything is stored.
voiceConnections.put('/:id', async (c) => {
  const id = connectionId.safeParse(c.req.param('id'))
  if (!id.success) return c.json({ error: 'Unknown voice connection' }, 404)
  const body: unknown = await c.req.json().catch(() => null)
  try {
    const { before, after, written } = await saveVoiceConnection(id.data, body)
    if (written) {
      await logAuditEvent({
        userId: getCurrentUserId(c),
        object: 'settings',
        objectId: 'global',
        action: 'updated',
        details: buildSettingsAuditDetails(before, after),
      })
    }
    return c.json(await voiceConnectionView(id.data, after))
  } catch (error) {
    if (error instanceof VoiceProviderError) return c.json({ error: error.message }, error.status)
    console.error('[voice] Failed to save a voice connection:', error)
    return c.json({ error: 'Could not save the voice connection.' }, 500)
  }
})

/**
 * A connection with models of its own (Local, `VoiceModelStore`): get one,
 * stop or dismiss a download, delete one. The models are on this host's disk,
 * and progress reaches open pages over the live feed.
 */
async function modelAction(c: Context, act: (store: ReturnType<typeof voiceModelStore>, model: string) => Promise<void>, status: 200 | 202 = 200) {
  const id = connectionId.safeParse(c.req.param('id'))
  if (!id.success) return c.json({ error: 'Unknown voice connection' }, 404)
  try {
    await act(voiceModelStore(id.data), c.req.param('model') ?? '')
    return c.json({ success: true }, status)
  } catch (error) {
    if (error instanceof VoiceProviderError) return c.json({ error: error.message }, error.status)
    console.error('[voice] A model request failed:', error)
    return c.json({ error: error instanceof Error ? error.message : 'The model request failed.' }, 500)
  }
}
voiceConnections.post('/:id/models/:model/download', (c) => modelAction(c, (store, model) => store.download(model), 202))
voiceConnections.delete('/:id/models/:model/download', (c) => modelAction(c, (store, model) => store.cancelDownload(model)))
voiceConnections.delete('/:id/models/:model', (c) => modelAction(c, (store, model) => store.delete(model)))

export default voiceConnections
