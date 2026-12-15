// @libsql-must-pass
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getSettings, mutateSettings } from '@shared/lib/config/settings'
import { createTestDatabase, type TestDatabase } from '@shared/lib/db/testing/create-test-database'
import { getVoiceProvider } from '@shared/lib/voice'
import type { VoiceConnectionView } from '@shared/lib/voice/connection-types'
import app from './index'

let handle: TestDatabase
let testDb: TestDatabase['db']
vi.mock('@shared/lib/db', () => ({ get db() { return testDb } }))

const json = async (response: Response | Promise<Response>) => (await response).json()
const save = (id: string, body: unknown) => app.request(`/api/voice/connections/${id}`, {
  method: 'PUT',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
})
async function connection(id: string): Promise<VoiceConnectionView> {
  const { connections } = await json(app.request('/api/voice/connections')) as { connections: VoiceConnectionView[] }
  return connections.find((entry) => entry.id === id)!
}

/** Settings → Voice's connections through the real app: one listing, one checked save per connection. */
describe('voice connections', () => {
  beforeEach(async () => {
    handle = await createTestDatabase()
    testDb = handle.db
    vi.stubEnv('DEEPGRAM_API_KEY', '')
    vi.stubEnv('OPENAI_API_KEY', '')
  })
  afterEach(async () => {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    await handle.close()
  })

  it('lists every connection with what it can take, what it needs, and where its key comes from', async () => {
    vi.stubEnv('OPENAI_API_KEY', 'sk-from-env')
    const { connections } = await json(app.request('/api/voice/connections')) as { connections: VoiceConnectionView[] }
    // Local, which runs models of its own, has its own suite (voice-local.test.ts).
    expect(connections.filter((connection) => connection.id !== 'local')).toEqual([
      {
        id: 'deepgram', name: 'Deepgram',
        roles: { stt: { ready: false, reason: 'Requires API key' }, tts: { ready: false, reason: 'Requires API key' } },
        credential: { source: 'none', envVar: 'DEEPGRAM_API_KEY' },
      },
      {
        id: 'openai', name: 'OpenAI',
        roles: { stt: { ready: true }, tts: { ready: true }, conversation: { ready: true } },
        credential: { source: 'env', envVar: 'OPENAI_API_KEY' },
      },
      {
        // Signs in instead of taking a key.
        id: 'platform', name: 'Platform',
        roles: { stt: { ready: false, reason: 'Sign in required' }, tts: { ready: false, reason: 'Sign in required' }, conversation: { ready: false, reason: 'Sign in required' } },
      },
    ])
    expect(JSON.stringify(connections)).not.toContain('sk-from-env')
  })

  it('tries a new key with the vendor before storing it, and stores nothing it refuses', async () => {
    const validate = vi.spyOn(getVoiceProvider('deepgram'), 'validateKey').mockResolvedValue({ valid: false, error: 'Invalid API key' })
    const refused = await save('deepgram', { apiKey: ' dg-wrong ' })
    expect(refused.status).toBe(400)
    expect(await refused.json()).toEqual({ error: 'Invalid API key' })
    expect(validate).toHaveBeenCalledWith('dg-wrong')
    expect((await getSettings()).apiKeys?.deepgramApiKey).toBeUndefined()

    validate.mockRejectedValue(new Error('socket hang up'))
    const unreachable = await save('deepgram', { apiKey: 'dg-key' })
    expect(unreachable.status).toBe(502)
    expect(await unreachable.json()).toEqual({ error: 'Could not check the key with Deepgram: socket hang up' })

    validate.mockResolvedValue({ valid: true })
    const saved = await save('deepgram', { apiKey: 'dg-key' })
    expect(saved.status).toBe(200)
    const view = await saved.json()
    expect(view).toMatchObject({ id: 'deepgram', credential: { source: 'settings' }, roles: { stt: { ready: true }, tts: { ready: true } } })
    expect(JSON.stringify(view)).not.toContain('dg-key')
    expect((await getSettings()).apiKeys?.deepgramApiKey).toBe('dg-key')

    await mutateSettings((settings) => { settings.voice = { routing: { stt: 'deepgram', tts: null, conversation: null } } })
    expect(await json(app.request('/api/voice/configured'))).toMatchObject({ capabilities: { stt: true }, sttProvider: 'deepgram' })

    // Removing it needs no check.
    validate.mockClear()
    expect((await save('deepgram', { apiKey: null })).status).toBe(200)
    expect(validate).not.toHaveBeenCalled()
    expect((await connection('deepgram')).credential).toEqual({ source: 'none', envVar: 'DEEPGRAM_API_KEY' })
    expect((await getSettings()).apiKeys?.deepgramApiKey).toBeUndefined()
  })

  it('takes only the fields a connection has', async () => {
    // Platform signs in: there is no key to save.
    expect((await save('platform', { apiKey: 'sk-anything' })).status).toBe(400)
    expect((await save('deepgram', { model: 'nova-3' })).status).toBe(400)
    expect((await save('deepgram', 'not an object')).status).toBe(400)
    expect((await save('elevenlabs', {})).status).toBe(404)
    expect((await getSettings()).apiKeys?.openaiApiKey).toBeUndefined()
  })

  it('keeps a default voice per connection, one it offers', async () => {
    const refused = await save('deepgram', { ttsVoice: 'marin' })
    expect(refused.status).toBe(400)
    expect(await refused.json()).toEqual({ error: 'Deepgram does not offer that voice.' })

    expect((await save('deepgram', { ttsVoice: 'aura-2-luna-en' })).status).toBe(200)
    expect((await save('openai', { ttsVoice: 'cedar' })).status).toBe(200)
    expect((await getSettings()).voice?.connections).toEqual({ deepgram: { ttsVoice: 'aura-2-luna-en' }, openai: { ttsVoice: 'cedar' } })
  })

  it('a routing edit keeps each connection\'s default voice', async () => {
    vi.stubEnv('DEEPGRAM_API_KEY', 'dg-env')
    await mutateSettings((settings) => { settings.voice = { routing: { stt: 'deepgram', tts: 'deepgram', conversation: 'chained' } } })
    expect((await save('deepgram', { ttsVoice: 'aura-2-luna-en' })).status).toBe(200)

    const routed = await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ voice: { routing: { conversation: null } } }),
    })
    expect(routed.status).toBe(200)
    expect((await getSettings()).voice?.connections?.deepgram).toEqual({ ttsVoice: 'aura-2-luna-en' })
    expect(await json(app.request('/api/voice/configured'))).toMatchObject({ defaultVoice: 'aura-2-luna-en' })
  })
})
