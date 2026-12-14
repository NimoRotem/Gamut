/**
 * Voice settings from before per-role routing named one provider for
 * everything (`voice.sttProvider`) and kept the workspace's default voice and
 * each person's own pick flat (`voice.ttsVoice`, user `voice.ttsVoice`), with
 * `legacyTtsProvider` saying which connection a flat personal pick belonged
 * to. The app read them through fallbacks. Move them to the routed shape
 * once, so the app reads only that:
 *
 * - each person's flat pick joins their per-connection picks (`ttsVoices`)
 *   under the connection it was made on, an existing pick there winning;
 * - the single provider becomes `routing` (Deepgram's call is chained, the
 *   others' is their own Live), and the flat default voice becomes that
 *   connection's (`connections[tts].ttsVoice`).
 *
 * People go first: their picks are filed under the owner the app settings
 * name, which the app-settings step then removes. A re-run finds nothing flat
 * left and writes nothing. The old shapes are frozen here, not imported.
 */
import { and, eq } from 'drizzle-orm'
import { z } from 'zod'
import { SETTINGS_RECORD_KEY } from '../../app-records/record-schemas'
import { compareAndSetRecord, parseRecordValue, readStoredRecord, serializeRecordValue } from '../../app-records/records'
import { persistedSettingsSchema } from '../../config/settings-schema'
import { changesOf } from '../batch'
import { userSettings } from '../schema'
import type { DataMigration, DataMigrationDb } from './index'

const PROVIDERS = ['deepgram', 'openai', 'platform'] as const
const provider = z.enum(PROVIDERS)

/** The stored voice section as it could be before this migration: routed, flat, or both. */
const storedVoiceSchema = z.object({
  routing: z.object({ stt: z.string().nullable(), tts: z.string().nullable(), conversation: z.string().nullable() }).optional(),
  connections: z.record(z.string(), z.record(z.string(), z.unknown())).optional(),
  legacyTtsProvider: z.string().optional(),
  sttProvider: provider.optional(),
  ttsVoice: z.string().optional(),
}).loose()
type StoredVoice = z.infer<typeof storedVoiceSchema>

const LEGACY_KEYS = ['sttProvider', 'ttsVoice', 'legacyTtsProvider'] as const

/** The routing a single-provider setting meant. */
function routingOf(voice: StoredVoice) {
  if (voice.routing) return voice.routing
  const one = voice.sttProvider ?? null
  return { stt: one, tts: one, conversation: one === 'deepgram' ? 'chained' : one }
}

/** The connection a flat personal pick was made on. */
function ownerOf(voice: StoredVoice | undefined): string | null {
  return voice ? voice.legacyTtsProvider ?? routingOf(voice).tts : null
}

async function routePersonalVoices(db: DataMigrationDb, owner: string | null): Promise<boolean> {
  let complete = true
  const rows = await db.select({ userId: userSettings.userId, settings: userSettings.settings }).from(userSettings).all()
  for (const row of rows) {
    let stored: Record<string, unknown>
    try {
      stored = JSON.parse(row.settings) as Record<string, unknown>
    } catch {
      continue // Unreadable rows read as defaults already.
    }
    const voice = stored.voice as Record<string, unknown> | undefined
    if (!voice || typeof voice !== 'object' || !('ttsVoice' in voice)) continue
    const { ttsVoice, ...rest } = voice
    const picks = (rest.ttsVoices && typeof rest.ttsVoices === 'object' ? rest.ttsVoices : {}) as Record<string, unknown>
    // A pick with no connection to belong to (no voice was ever set up) was never used: it goes.
    const next = typeof ttsVoice === 'string' && ttsVoice && owner ? { ...rest, ttsVoices: { [owner]: ttsVoice, ...picks } } : rest
    const written = await db.update(userSettings)
      .set({ settings: JSON.stringify({ ...stored, voice: next }), updatedAt: new Date() })
      .where(and(eq(userSettings.userId, row.userId), eq(userSettings.settings, row.settings)))
      .run()
    // Changed since it was read: the next boot moves it.
    if (changesOf(written) === 0) complete = false
  }
  return complete
}

export const routeVoiceSettings: DataMigration = {
  id: 13,
  name: 'route-voice-settings',
  async run(db) {
    const record = await readStoredRecord(SETTINGS_RECORD_KEY, db)
    const settings = record ? parseRecordValue(SETTINGS_RECORD_KEY, record.value, persistedSettingsSchema) as Record<string, unknown> : {}
    const parsed = storedVoiceSchema.safeParse(settings.voice)
    // A voice section the app cannot read reads as unset; it is left as it is.
    const voice = parsed.success ? parsed.data : undefined

    if (!(await routePersonalVoices(db, ownerOf(voice)))) return 'incomplete'
    if (!record || !voice || !LEGACY_KEYS.some((key) => key in voice)) return

    const routing = routingOf(voice)
    const connections = { ...voice.connections }
    if (routing.tts && voice.ttsVoice) {
      connections[routing.tts] = { ttsVoice: voice.ttsVoice, ...connections[routing.tts] }
    }
    const next: Record<string, unknown> = { ...voice }
    for (const key of LEGACY_KEYS) delete next[key]
    if (routing.stt !== null || routing.tts !== null || routing.conversation !== null || voice.routing) next.routing = routing
    if (Object.keys(connections).length) next.connections = connections
    const value = serializeRecordValue(SETTINGS_RECORD_KEY, { ...settings, voice: next }, persistedSettingsSchema)
    // Before HTTP binds nothing else writes settings; a lost race is retried next boot.
    if (!(await compareAndSetRecord(SETTINGS_RECORD_KEY, record.revision, value, db))) return 'incomplete'
  },
}
