// @libsql-must-pass
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getSettings, mutateSettings } from '@shared/lib/config/settings'
import { createTestDatabase, type TestDatabase } from '@shared/lib/db/testing/create-test-database'
import { findLocalVoiceModel } from '@shared/lib/voice/local/catalog'
import { markLocalModelInstalled, modelInstallDir } from '@shared/lib/voice/local/model-store'
import { consumeLocalSttToken } from '@shared/lib/voice/local/stt-token'
import type { VoiceConnectionView } from '@shared/lib/voice/connection-types'
import app from './index'

let handle: TestDatabase
let testDb: TestDatabase['db']
vi.mock('@shared/lib/db', () => ({ get db() { return testDb } }))

/** What a finished download leaves: the model's folder and its marker. */
async function install(id: string) {
  const model = findLocalVoiceModel(id)!
  await fs.promises.mkdir(modelInstallDir(model), { recursive: true })
  await markLocalModelInstalled(model)
}

const json = async (response: Response | Promise<Response>) => (await response).json()
/** Local's connection save: its default voice, or the model dictation uses. */
const save = (body: unknown) => app.request('/api/voice/connections/local', {
  method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
})
async function localConnection() {
  const { connections } = await json(app.request('/api/voice/connections')) as { connections: VoiceConnectionView[] }
  return connections.find((connection) => connection.id === 'local')
}

/** The Local provider through the real app: what it is ready for, its dictation token, its model choice. */
describe('Local voice', () => {
  let dataDir: string
  beforeEach(async () => {
    handle = await createTestDatabase()
    testDb = handle.db
    dataDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'local-voice-'))
    vi.stubEnv('SUPERAGENT_DATA_DIR', dataDir)
    await mutateSettings((settings) => { settings.voice = { routing: { stt: 'local', tts: 'local', conversation: 'chained' } } })
  })
  afterEach(async () => {
    vi.unstubAllEnvs()
    await handle.close()
    await fs.promises.rm(dataDir, { recursive: true, force: true })
  })

  it('is ready for each role once a model for it is downloaded', async () => {
    expect(await json(app.request('/api/voice/configured'))).toMatchObject({
      capabilities: { stt: false, tts: false, conversation: null }, configured: false,
    })

    await install('nemotron-en')
    expect(await json(app.request('/api/voice/configured'))).toMatchObject({
      capabilities: { stt: true, tts: false, conversation: null }, sttProvider: 'local', sttProtocol: 'local', voices: [],
    })

    await install('pocket-tts')
    expect(await json(app.request('/api/voice/configured'))).toMatchObject({
      capabilities: { stt: true, tts: true, conversation: 'chained' },
      voices: [{ id: 'pocket-tts:bria' }, { id: 'pocket-tts:loona' }],
      defaultVoice: 'pocket-tts:bria',
    })
    expect(await json(app.request('/api/voice/tts-session'))).toMatchObject({ provider: 'local', voice: 'pocket-tts:bria', connection: { transport: 'http' } })
  })

  it('keeps the shipped iOS and watch apps off a socket they cannot open', async () => {
    await install('nemotron-en')
    await install('pocket-tts')
    for (const route of ['/api/voice/configured', '/api/stt/configured']) {
      // Their flat fields (voice/mobile-compat.ts) leave Local out; capabilities still report it.
      expect(await json(app.request(route))).toMatchObject({
        configured: false, conversationEngine: null, capabilities: { stt: true, tts: true, conversation: 'chained' },
      })
    }
  })

  it('mints a one-time dictation token that names the picked model', async () => {
    expect((await app.request('/api/voice/token')).ok).toBe(false)

    await install('nemotron-en')
    const first = await json(app.request('/api/voice/token'))
    expect(first).toMatchObject({ provider: 'local', protocol: 'local', token: expect.any(String) })
    expect(await consumeLocalSttToken(first.token)).toEqual({ model: 'nemotron-en' })
    expect(await consumeLocalSttToken(first.token)).toBeNull()

    await install('nemotron-multilingual')
    expect((await save({ sttModel: 'nemotron-multilingual' })).status).toBe(200)
    const second = await json(app.request('/api/voice/token'))
    expect(await consumeLocalSttToken(second.token)).toEqual({ model: 'nemotron-multilingual' })
  })

  it('lists Local as a connection with models of its own, ready per role', async () => {
    expect(await localConnection()).toMatchObject({
      id: 'local',
      roles: { stt: { ready: false, reason: 'Download a model' }, tts: { ready: false, reason: 'Download a model' } },
      models: { sttModel: null, downloads: [], runtime: expect.any(String) },
    })
    // No key, and no voice mode of its own.
    expect(await localConnection()).not.toHaveProperty('credential')
    expect((await localConnection())?.roles).not.toHaveProperty('conversation')

    await install('nemotron-en')
    const local = await localConnection()
    expect(local?.roles).toEqual({ stt: { ready: true }, tts: { ready: false, reason: 'Download a model' } })
    expect(local?.models?.models.find((model) => model.id === 'nemotron-en')).toMatchObject({ role: 'stt', installed: true })
    expect(local?.models?.sttModel).toBe('nemotron-en')
  })

  it('picks the dictation model through the connection save, leaving the routing alone', async () => {
    await install('nemotron-en')
    await install('pocket-tts')

    expect((await save({ sttModel: 'unknown' })).status).toBe(400)
    expect((await save({ sttModel: 'pocket-tts' })).status).toBe(400)
    const notDownloaded = await save({ sttModel: 'nemotron-multilingual' })
    expect(notDownloaded.status).toBe(400)
    expect(await notDownloaded.json()).toEqual({ error: 'Download the model first.' })
    // Local takes no key.
    expect((await save({ apiKey: 'sk-anything' })).status).toBe(400)

    await install('nemotron-multilingual')
    expect(await json(save({ sttModel: 'nemotron-multilingual' }))).toMatchObject({ id: 'local', models: { sttModel: 'nemotron-multilingual' } })
    const { voice } = await getSettings()
    expect(voice?.routing).toEqual({ stt: 'local', tts: 'local', conversation: 'chained' })
    expect(voice?.connections?.local).toEqual({ sttModel: 'nemotron-multilingual' })

    // A later routing edit keeps it.
    expect((await app.request('/api/settings', {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ voice: { routing: { tts: null } } }),
    })).status).toBe(200)
    expect((await getSettings()).voice?.connections?.local).toEqual({ sttModel: 'nemotron-multilingual' })

    // Deleting it falls back to the first downloaded model.
    expect((await app.request('/api/voice/connections/local/models/nemotron-multilingual', { method: 'DELETE' })).status).toBe(200)
    expect((await localConnection())?.models?.sttModel).toBe('nemotron-en')
    expect((await app.request('/api/voice/connections/local/models/unknown', { method: 'DELETE' })).status).toBe(400)
  })

  it('serves model routes only for a connection with models', async () => {
    const refused = await app.request('/api/voice/connections/deepgram/models/nova-3/download', { method: 'POST' })
    expect(refused.status).toBe(400)
    expect(await refused.json()).toEqual({ error: 'Deepgram has no models to download here.' })
    expect((await app.request('/api/voice/connections/elevenlabs/models/x', { method: 'DELETE' })).status).toBe(404)
  })
})
