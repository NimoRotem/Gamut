/**
 * Local dictation socket
 *
 * The renderer streams microphone audio (16 kHz int16 mono, binary frames) to
 * /api/voice/local/stt?token=… and gets transcript events back as JSON, the
 * same events the Deepgram and OpenAI adapters produce. The token, minted by
 * `/api/voice/token` for a signed-in user and good once, is the credential.
 * Under /api so the cloud stream proxy forwards it for a remote workspace.
 *
 * Text frames from the renderer: `{"type":"finalize"}` (finals for what was
 * said so far, answered by `finalized`) and `{"type":"close"}` (trailing
 * finals, `finalized`, then a normal close).
 */

import type { IncomingMessage } from 'http'
import type { Duplex } from 'stream'
import type { ServerType } from '@hono/node-server'
import { WebSocketServer, type RawData, type WebSocket } from 'ws'
import { captureException } from '@shared/lib/error-reporting'
import { consumeLocalSttToken } from '@shared/lib/voice/local/stt-token'
import { findLocalVoiceModel, type LocalVoiceModel } from '@shared/lib/voice/local/catalog'
import { isLocalModelInstalled, workerModelSpec } from '@shared/lib/voice/local/model-store'
import { voiceWorker, type SttHandle } from '@shared/lib/voice/local/worker-host'

const STT_PATH = /^\/api\/voice\/local\/stt\/?$/
/** 100 ms of 16 kHz int16 is 3.2 KB; a frame far past that is not microphone audio. */
const MAX_MESSAGE_BYTES = 256 * 1024
/** Audio held while the model loads (a second or two): about a minute at most. */
const MAX_PENDING_BYTES = 2 * 1024 * 1024

const sttWss = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE_BYTES })

function deny(socket: Duplex, status: string): void {
  socket.write(`HTTP/1.1 ${status}\r\n\r\n`)
  socket.destroy()
}

function bytesOf(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data
  if (Array.isArray(data)) return Buffer.concat(data)
  return Buffer.from(data)
}

export function setupLocalVoiceSocket(server: ServerType): void {
  server.on('upgrade', (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    // eslint-disable-next-line local-rules/no-unhandled-throwing-builtins -- request.url from the HTTP server always parses
    const url = new URL(request.url || '', `http://${request.headers.host}`)
    if (!STT_PATH.test(url.pathname)) return
    const token = url.searchParams.get('token')
    const language = url.searchParams.get('language') || undefined
    if (!token) return deny(socket, '401 Unauthorized')
    consumeLocalSttToken(token).then((admitted) => {
      if (!admitted) return deny(socket, '401 Unauthorized')
      const model = findLocalVoiceModel(admitted.model)
      sttWss.handleUpgrade(request, socket, head, (ws) => serveDictation(ws, model, language))
    }).catch(() => socket.destroy())
  })
}

function serveDictation(ws: WebSocket, model: LocalVoiceModel | undefined, language: string | undefined): void {
  const send = (message: Record<string, unknown>) => {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(message))
  }
  let handle: SttHandle | null = null
  let pending: Buffer[] = []
  let pendingBytes = 0
  let finalizeQueued = false
  let closeQueued = false
  let gone = false

  const finish = async (current: SttHandle) => {
    await current.close(true)
    if (ws.readyState === ws.OPEN) ws.close(1000)
  }

  ws.on('error', (error) => {
    captureException(error, { tags: { component: 'local-voice-socket', operation: 'receive' }, level: 'warning' })
    ws.terminate()
  })
  ws.on('close', () => {
    gone = true
    if (handle && !closeQueued) void handle.close(false)
  })
  ws.on('message', (data, isBinary) => {
    if (isBinary) {
      const bytes = bytesOf(data)
      if (handle) handle.audio(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength))
      else if (pendingBytes + bytes.length <= MAX_PENDING_BYTES) {
        pending.push(bytes)
        pendingBytes += bytes.length
      }
      return
    }
    let message: { type?: string }
    try { message = JSON.parse(bytesOf(data).toString()) } catch { return }
    if (message.type === 'finalize') {
      if (handle) handle.finalize()
      else finalizeQueued = true
    } else if (message.type === 'close') {
      closeQueued = true
      if (handle) void finish(handle)
    }
  })

  void (async () => {
    // Deleted since the token was minted (a minute at most).
    if (!model || !isLocalModelInstalled(model)) {
      send({ type: 'error', message: 'That speech-to-text model is no longer downloaded. Download one in Settings > Voice.' })
      ws.close(1011, 'No model')
      return
    }
    const opened = await voiceWorker.openStt(
      workerModelSpec(model),
      language,
      (type, text) => send({ type, text }),
      (message) => {
        send({ type: 'error', message })
        if (ws.readyState === ws.OPEN) ws.close(1011, 'Voice engine error')
      },
    )
    if (gone) {
      void opened.close(false)
      return
    }
    handle = opened
    send({ type: 'ready', model: model.id, runtime: voiceWorker.runtime()?.provider ?? 'cpu' })
    for (const chunk of pending) opened.audio(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength))
    pending = []
    pendingBytes = 0
    if (finalizeQueued) opened.finalize()
    if (closeQueued) await finish(opened)
  })().catch((error: unknown) => {
    captureException(error, { tags: { component: 'local-voice-socket', operation: 'open' } })
    send({ type: 'error', message: error instanceof Error ? error.message : 'Could not start local dictation' })
    if (ws.readyState === ws.OPEN) ws.close(1011, 'Open failed')
  })
}
