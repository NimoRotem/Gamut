// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { MockWebSocket } from '@shared/test/mock-websocket'
import { createSttAdapter } from '../../registry/stt'
import type { TranscriptEvent } from '../../contracts/stt'

vi.mock('@renderer/lib/env', () => ({ getApiBaseUrl: () => 'http://localhost:47891' }))

describe('Local dictation adapter', () => {
  beforeEach(() => {
    MockWebSocket.instances = []
    MockWebSocket.autoOpen = false
    vi.stubGlobal('WebSocket', MockWebSocket)
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  async function open() {
    const adapter = createSttAdapter('local', 'local')
    const events: TranscriptEvent[] = []
    const errors: Error[] = []
    adapter.onTranscript((event) => events.push(event))
    adapter.onError((error) => errors.push(error))
    const connected = adapter.connect('one-time-token')
    const ws = MockWebSocket.instances[0]
    ws.simulateOpen()
    await connected
    return { adapter, ws, events, errors }
  }

  it("opens the app's own socket with the one-time token, and sends audio as binary frames", async () => {
    const { adapter, ws } = await open()
    expect(ws.url).toBe('ws://localhost:47891/api/voice/local/stt?token=one-time-token')
    const chunk = new Int16Array([1, -1, 2, -2]).buffer
    adapter.sendAudio(chunk)
    expect(ws.sent).toEqual([chunk])
  })

  it("passes the host's events through as the shared transcript events", async () => {
    const { ws, events } = await open()
    ws.simulateMessage({ type: 'ready', model: 'nemotron-en' })
    ws.simulateMessage({ type: 'speech_started', text: '' })
    ws.simulateMessage({ type: 'interim', text: 'what is' })
    ws.simulateMessage({ type: 'interim', text: '' })
    ws.simulateMessage({ type: 'final', text: 'What is the capital of France' })
    ws.simulateMessage({ type: 'speech_ended', text: '' })
    expect(events).toEqual([
      { type: 'speech_started', text: '' },
      { type: 'interim', text: 'what is' },
      { type: 'final', text: 'What is the capital of France' },
      { type: 'speech_ended', text: '' },
    ])
  })

  it('asks for finals mid-stream with finalize(), answered by finalized', async () => {
    const { adapter, ws, events } = await open()
    adapter.finalize()
    expect(ws.sent).toEqual([JSON.stringify({ type: 'finalize' })])
    ws.simulateMessage({ type: 'final', text: 'hello' })
    ws.simulateMessage({ type: 'finalized', text: '' })
    expect(events.map((event) => event.type)).toEqual(['final', 'finalized'])
  })

  it("finish() asks the host to close, keeps the trailing finals, and completes on the host's close", async () => {
    const { adapter, ws, events } = await open()
    const finished = adapter.finish()
    expect(ws.sent).toEqual([JSON.stringify({ type: 'close' })])
    ws.simulateMessage({ type: 'final', text: 'the tail' })
    ws.simulateClose(1000)
    await finished
    expect(events).toEqual([{ type: 'final', text: 'the tail' }])
  })

  it("surfaces the host's error, such as a missing model", async () => {
    const { ws, errors } = await open()
    ws.simulateMessage({ type: 'error', message: 'No speech-to-text model is downloaded.' })
    expect(errors.map((error) => error.message)).toEqual(['No speech-to-text model is downloaded.'])
  })
})
