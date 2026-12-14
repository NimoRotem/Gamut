// @libsql-must-pass
import { afterEach, beforeEach, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'
import { createTestDatabase, type TestDatabase } from '../testing/create-test-database'
import { SETTINGS_RECORD_KEY } from '../../app-records/record-schemas'
import { insertRecordIfAbsent, readStoredRecord } from '../../app-records/records'
import { loadSettingsStrict } from '../../config/settings'
import { userSettings } from '../schema'
import { runDataMigrations } from './index'
import { routeVoiceSettings } from './0013-route-voice-settings'

let handle: TestDatabase
beforeEach(async () => {
  handle = await createTestDatabase()
})
afterEach(async () => {
  await handle.close()
})

async function storeSettings(value: Record<string, unknown>) {
  await insertRecordIfAbsent(SETTINGS_RECORD_KEY, JSON.stringify(value), handle.db)
}
async function storedSettings() {
  return JSON.parse((await readStoredRecord(SETTINGS_RECORD_KEY, handle.db))!.value) as Record<string, any>
}
async function storeUser(userId: string, settings: Record<string, unknown>) {
  await handle.db.insert(userSettings).values({ userId, settings: JSON.stringify(settings), updatedAt: new Date() }).run()
}
async function storedUser(userId: string) {
  const [row] = await handle.db.select({ settings: userSettings.settings }).from(userSettings).where(eq(userSettings.userId, userId)).all()
  return JSON.parse(row.settings) as Record<string, any>
}

it('moves a single-provider deployment and its people\'s picks to the routed shape', async () => {
  await storeSettings({ shareAnalytics: false, voice: { sttProvider: 'deepgram', ttsVoice: 'aura-2-zeus-en' } })
  await storeUser('ana', { theme: 'dark', voice: { ttsVoice: 'aura-2-luna-en', ttsSpeed: 1.2 } })
  // A pick already made on the connection wins over the flat one.
  await storeUser('ben', { voice: { ttsVoice: 'aura-2-luna-en', ttsVoices: { deepgram: 'aura-2-thalia-en', openai: 'cedar' } } })
  await storeUser('cy', { theme: 'light' })

  expect(await runDataMigrations(handle.db, [routeVoiceSettings])).toEqual([13])

  expect(await storedSettings()).toEqual({
    shareAnalytics: false,
    voice: { routing: { stt: 'deepgram', tts: 'deepgram', conversation: 'chained' }, connections: { deepgram: { ttsVoice: 'aura-2-zeus-en' } } },
  })
  expect((await loadSettingsStrict(handle.db)).voice).toEqual({
    routing: { stt: 'deepgram', tts: 'deepgram', conversation: 'chained' }, connections: { deepgram: { ttsVoice: 'aura-2-zeus-en' } },
  })
  expect(await storedUser('ana')).toEqual({ theme: 'dark', voice: { ttsSpeed: 1.2, ttsVoices: { deepgram: 'aura-2-luna-en' } } })
  expect(await storedUser('ben')).toEqual({ voice: { ttsVoices: { deepgram: 'aura-2-thalia-en', openai: 'cedar' } } })
  expect(await storedUser('cy')).toEqual({ theme: 'light' })
})

it('files a flat personal pick under the connection it was made on, after routing already changed', async () => {
  // Routed by #2553 on its first edit: the flat pick belongs to Platform, which read aloud then.
  await storeSettings({ voice: {
    routing: { stt: 'openai', tts: 'openai', conversation: 'openai' }, connections: { openai: { ttsVoice: 'ash' } }, legacyTtsProvider: 'platform',
  } })
  await storeUser('ana', { voice: { ttsVoice: 'marin' } })

  await runDataMigrations(handle.db, [routeVoiceSettings])

  expect((await storedSettings()).voice).toEqual({ routing: { stt: 'openai', tts: 'openai', conversation: 'openai' }, connections: { openai: { ttsVoice: 'ash' } } })
  expect(await storedUser('ana')).toEqual({ voice: { ttsVoices: { platform: 'marin' } } })
})

it('a Platform or OpenAI single provider routes its call to its own Live', async () => {
  await storeSettings({ voice: { sttProvider: 'platform' } })
  await runDataMigrations(handle.db, [routeVoiceSettings])
  expect((await storedSettings()).voice).toEqual({ routing: { stt: 'platform', tts: 'platform', conversation: 'platform' } })
})

it('leaves a deployment that never set voice up unrouted, and drops picks no connection owned', async () => {
  await storeSettings({ shareAnalytics: true })
  await storeUser('ana', { voice: { ttsVoice: 'marin', holdSound: false } })

  await runDataMigrations(handle.db, [routeVoiceSettings])

  expect(await storedSettings()).toEqual({ shareAnalytics: true })
  expect(await storedUser('ana')).toEqual({ voice: { holdSound: false } })
})

it('writes nothing on a second run, and nothing for settings already routed', async () => {
  await storeSettings({ voice: { sttProvider: 'openai', ttsVoice: 'marin' } })
  await storeUser('ana', { voice: { ttsVoice: 'cedar' } })
  await runDataMigrations(handle.db, [routeVoiceSettings])
  const revision = (await readStoredRecord(SETTINGS_RECORD_KEY, handle.db))!.revision
  const settings = await storedSettings()
  const user = await storedUser('ana')

  // The ledger would skip it; run it again directly, as a crash before the ledger write would.
  await routeVoiceSettings.run(handle.db)

  expect((await readStoredRecord(SETTINGS_RECORD_KEY, handle.db))!.revision).toBe(revision)
  expect(await storedSettings()).toEqual(settings)
  expect(await storedUser('ana')).toEqual(user)
})

it('leaves a voice section the app cannot read as it is', async () => {
  await storeSettings({ voice: { sttProvider: 'elevenlabs' } })
  await runDataMigrations(handle.db, [routeVoiceSettings])
  expect((await storedSettings()).voice).toEqual({ sttProvider: 'elevenlabs' })
})
