// @libsql-must-pass
import { mutateSettings } from '@shared/lib/config/settings'
import { getVoiceProvider } from '@shared/lib/voice'
import { patchVoiceSettings } from '@shared/lib/voice/routing'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createTestDatabase, type TestDatabase } from '@shared/lib/db/testing/create-test-database'
import app from './index'

let handle: TestDatabase
let testDb: TestDatabase['db']
vi.mock('@shared/lib/db', () => ({ get db() { return testDb } }))

/**
 * The voice router moved from /api/stt to /api/voice when it outgrew speech
 * recognition (it also mints text-to-speech credentials).
 * The old prefix stays mounted: the speech-recognition polyfill is cached in
 * browsers for an hour and fetches its token from the prefix it was built
 * with, and third-party dashboards may have the old paths baked in. Assert
 * against the real app so a re-ordering or a dropped mount is caught.
 */
describe('voice routes answer under both prefixes', () => {
  // The voice settings are read from the app database.
  beforeEach(async () => {
    handle = await createTestDatabase()
    testDb = handle.db
  })
  afterEach(async () => {
    vi.restoreAllMocks()
    await handle.close()
  })

  it.each(['/api/voice/configured', '/api/stt/configured'])('%s', async (path) => {
    const res = await app.request(path)
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body).toMatchObject({ configured: expect.any(Boolean), supportsTts: expect.any(Boolean) })
  })
  it.each([
    ['deepgram', 'chained', 'deepgram'],
    ['openai', 'openai-live', 'openai-realtime'],
  ] as const)('keeps the iOS and watch contract with %s for every role', async (sttProvider, engine, protocol) => {
    await mutateSettings(s => {
      s.voice = { routing: { stt: sttProvider, tts: sttProvider, conversation: sttProvider === 'deepgram' ? 'chained' : sttProvider } }
      s.apiKeys = { openaiApiKey: 'private-key', deepgramApiKey: 'private-key' }
    })
    vi.spyOn(getVoiceProvider(sttProvider), 'mintEphemeralToken').mockResolvedValue('short-lived')
    for (const prefix of ['/api/stt', '/api/voice']) {
      const status = await (await app.request(prefix + '/configured')).json()
      expect(status).toMatchObject({
        configured: true, supportsTts: true, sttProvider, sttProtocol: protocol, conversationEngine: engine,
        voices: expect.any(Array), defaultVoice: expect.any(String),
      })
      expect(JSON.stringify(status)).not.toContain('private-key')
      expect(await (await app.request(prefix + '/token')).json()).toEqual({
        provider: sttProvider, protocol, token: 'short-lived',
      })
    }
  })

  it('routes mixed speech independently without advertising a Deepgram-only call to iOS', async () => {
    await mutateSettings(s => {
      s.apiKeys = { openaiApiKey: 'oa', deepgramApiKey: 'dg' }
      s.voice = { routing: { stt: 'deepgram', tts: 'openai', conversation: 'chained' } }
    })
    const status = await (await app.request('/api/voice/configured')).json()
    expect(status).toMatchObject({
      configured: true, supportsTts: false, conversationEngine: null, sttProtocol: 'deepgram',
      capabilities: { stt: true, tts: true, conversation: 'chained' },
    })
    const mint = vi.spyOn(getVoiceProvider('deepgram'), 'mintEphemeralToken').mockResolvedValue('token')
    expect(await (await app.request('/api/voice/token')).json()).toEqual({ provider: 'deepgram', protocol: 'deepgram', token: 'token' })
    expect(mint).toHaveBeenCalledWith('dg')
    const save = (ttsVoice: string | null) => app.request('/api/user-settings', {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ voice: { ttsVoice } }),
    })
    expect((await save('aura-2-thalia-en')).status).toBe(400)
    expect((await save('cedar')).status).toBe(200)
    expect(await (await app.request('/api/voice/tts-session')).json()).toMatchObject({
      provider: 'openai', voice: 'cedar', connection: { transport: 'http' },
    })
    const switchTts = (tts: 'deepgram' | 'openai') => mutateSettings(s => {
      s.voice = patchVoiceSettings(s.voice, { routing: { tts } })
    })
    await switchTts('deepgram')
    expect((await save('aura-2-thalia-en')).status).toBe(200)
    expect((await (await app.request('/api/voice/tts-session')).json()).voice).toBe('aura-2-thalia-en')
    // The old token-only read-aloud route is gone: every client uses /tts-session.
    expect((await app.request('/api/voice/tts-token')).status).toBe(404)
    await switchTts('openai')
    expect((await (await app.request('/api/user-settings')).json()).voice).toEqual({ ttsVoice: 'cedar' })
    expect((await save(null)).status).toBe(200)
    await switchTts('deepgram')
    expect((await (await app.request('/api/user-settings')).json()).voice).toEqual({ ttsVoice: 'aura-2-thalia-en' })
  })

  it('allows a Live-only call without advertising dictation to the watch', async () => {
    await mutateSettings(s => {
      s.apiKeys = { openaiApiKey: 'oa' }
      s.voice = { routing: { stt: null, tts: null, conversation: 'openai' } }
    })
    expect(await (await app.request('/api/voice/configured')).json()).toMatchObject({
      configured: true, supportsTts: false, conversationEngine: 'openai-live',
      capabilities: { stt: false, tts: false, conversation: 'openai-live' },
    })
    expect((await (await app.request('/api/stt/configured')).json()).configured).toBe(false)
    expect((await app.request('/api/voice/token')).status).toBe(400)
    expect((await app.request('/api/voice/tts-session')).status).toBe(400)
  })
})
