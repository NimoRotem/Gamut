import { getApiBaseUrl } from '@renderer/lib/env'
import { WebSocketSttAdapter } from '../../shared/websocket-stt'

/**
 * Dictation on this computer: microphone audio goes to the app's own API
 * (`/api/voice/local/stt`), where the voice worker transcribes it with the
 * downloaded model. The host speaks the same events the vendors' adapters
 * map to, so this adapter only forwards them.
 */
export class LocalSttAdapter extends WebSocketSttAdapter {
  protected readonly connectErrorLabel = 'Local dictation'
  protected readonly closeErrorLabel = 'Local dictation'

  constructor(private readonly language?: string) {
    super()
  }

  protected createSocket(token: string): WebSocket {
    const baseUrl = getApiBaseUrl()
    const protocol = baseUrl.startsWith('https') || window.location.protocol === 'https:' ? 'wss' : 'ws'
    const host = baseUrl ? baseUrl.replace(/^https?:\/\//, '') : window.location.host
    const query = new URLSearchParams({ token, ...(this.language ? { language: this.language } : {}) })
    const url = `${protocol}://${host}/api/voice/local/stt?${query}`
    const ws = new WebSocket(url)
    ws.binaryType = 'arraybuffer'
    return ws
  }

  protected writeAudio(chunk: ArrayBuffer): void {
    this.ws?.send(chunk)
  }

  protected requestFinalize(): boolean {
    // The host sends the trailing finals and `finalized`, then closes normally.
    this.ws?.send(JSON.stringify({ type: 'close' }))
    return true
  }

  protected requestMidStreamFinalize(): void {
    this.ws?.send(JSON.stringify({ type: 'finalize' }))
  }

  protected handleMessage(data: { type?: string; text?: string; message?: string }): void {
    switch (data.type) {
      case 'interim':
      case 'final':
        if (data.text) this.emitTranscript({ type: data.type, text: data.text })
        break
      case 'speech_started':
      case 'speech_ended':
      case 'finalized':
        this.emitTranscript({ type: data.type, text: '' })
        break
      case 'error':
        if (!this.isFinishing) this.emitError(this.noteError(new Error(data.message || 'Local dictation failed')))
        break
    }
  }
}
