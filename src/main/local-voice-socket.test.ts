import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import type { ServerType } from '@hono/node-server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import WebSocket from 'ws'
import { findLocalVoiceModel } from '@shared/lib/voice/local/catalog'
import { markLocalModelInstalled, modelInstallDir } from '@shared/lib/voice/local/model-store'
import { mintLocalSttToken } from '@shared/lib/voice/local/stt-token'
import type { SttEventType } from '@shared/lib/voice/local/worker-protocol'

const worker = vi.hoisted(() => ({
  opened: [] as Array<{ model: string; language?: string; onEvent: (type: SttEventType, text: string) => void; audio: Uint8Array[]; closed?: boolean }>,
  release: null as (() => void) | null,
}))
vi.mock('@shared/lib/voice/local/worker-host', () => ({
  voiceWorker: {
    runtime: () => ({ provider: 'cpu', addon: 'addon', threads: 2 }),
    async openStt(model: { id: string }, language: string | undefined, onEvent: (type: SttEventType, text: string) => void) {
      const session = { model: model.id, language, onEvent, audio: [] as Uint8Array[], closed: false }
      worker.opened.push(session)
      // Held open until the test lets it, as a model loading would.
      await new Promise<void>((resolve) => { worker.release = resolve })
      return {
        audio: (pcm: Uint8Array) => { session.audio.push(new Uint8Array(pcm)) },
        finalize: () => onEvent('finalized', ''),
        close: async (flush: boolean) => {
          session.closed = true
          if (flush) onEvent('finalized', '')
        },
      }
    },
  },
}))

import { setupLocalVoiceSocket } from './local-voice-socket'

let server: http.Server
let dataDir: string
const url = (query: string) => `ws://127.0.0.1:${(server.address() as AddressInfo).port}/api/voice/local/stt${query}`

/** The status an upgrade was refused with, or 101 when it opened. */
function upgradeStatus(target: string): Promise<number> {
  return new Promise((resolve) => {
    const ws = new WebSocket(target)
    ws.on('open', () => { ws.close(); resolve(101) })
    ws.on('unexpected-response', (_request, response) => resolve(response.statusCode ?? 0))
    ws.on('error', () => {})
  })
}

describe('the Local dictation socket', () => {
  beforeEach(async () => {
    worker.opened = []
    dataDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'local-voice-socket-'))
    vi.stubEnv('SUPERAGENT_DATA_DIR', dataDir)
    const model = findLocalVoiceModel('nemotron-en')!
    await fs.promises.mkdir(modelInstallDir(model), { recursive: true })
    await markLocalModelInstalled(model)
    server = http.createServer()
    setupLocalVoiceSocket(server as unknown as ServerType)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  })
  afterEach(async () => {
    await new Promise((resolve) => server.close(resolve))
    vi.unstubAllEnvs()
    await fs.promises.rm(dataDir, { recursive: true, force: true })
  })

  it('opens only with a token, and each token once', async () => {
    expect(await upgradeStatus(url(''))).toBe(401)
    expect(await upgradeStatus(url('?token=made-up'))).toBe(401)
    const token = await mintLocalSttToken('nemotron-en')
    const first = upgradeStatus(url(`?token=${token}`))
    await vi.waitFor(() => expect(worker.opened).toHaveLength(1))
    worker.release?.()
    expect(await first).toBe(101)
    expect(await upgradeStatus(url(`?token=${token}`))).toBe(401)
  })

  it('holds audio while the model loads, then relays transcripts and closes after the trailing finals', async () => {
    const token = await mintLocalSttToken('nemotron-en')
    const ws = new WebSocket(url(`?token=${token}&language=en`))
    const received: Array<Record<string, unknown>> = []
    ws.on('message', (data) => received.push(JSON.parse(String(data))))
    const closed = new Promise<number>((resolve) => ws.on('close', (code) => resolve(code)))
    await new Promise((resolve) => ws.on('open', resolve))

    ws.send(Buffer.from([1, 2, 3, 4]))
    await vi.waitFor(() => expect(worker.opened).toHaveLength(1))
    expect(worker.opened[0]).toMatchObject({ model: 'nemotron-en', language: 'en' })
    worker.release?.()
    await vi.waitFor(() => expect(received[0]).toEqual({ type: 'ready', model: 'nemotron-en', runtime: 'cpu' }))
    await vi.waitFor(() => expect(worker.opened[0].audio).toEqual([new Uint8Array([1, 2, 3, 4])]))

    worker.opened[0].onEvent('final', 'hello there')
    ws.send(JSON.stringify({ type: 'close' }))
    expect(await closed).toBe(1000)
    expect(received.slice(1)).toEqual([{ type: 'final', text: 'hello there' }, { type: 'finalized', text: '' }])
    expect(worker.opened[0].closed).toBe(true)
  })

  it('says so when the model was deleted after the token was minted', async () => {
    const token = await mintLocalSttToken('nemotron-multilingual')
    const ws = new WebSocket(url(`?token=${token}`))
    const received: Array<Record<string, unknown>> = []
    ws.on('message', (data) => received.push(JSON.parse(String(data))))
    expect(await new Promise<number>((resolve) => ws.on('close', (code) => resolve(code)))).toBe(1011)
    expect(received).toEqual([{ type: 'error', message: expect.stringContaining('no longer downloaded') }])
    expect(worker.opened).toEqual([])
  })
})
