import type { VoiceConversationEngine } from './conversation-types'
import type { VoiceRouting } from './routing'
import type { SttProtocol } from './stt-protocol'

/**
 * The shipped iOS and watch apps, which predate `capabilities`: the one place
 * voice keeps their shape. They read three flat fields of
 * `GET /api/voice/configured` (the watch through the `/api/stt` alias, see
 * `src/api/index.ts`) instead of `capabilities`, and these fields keep them
 * off what they cannot do:
 *
 * - `configured`: dictation, only on a protocol they open (Deepgram's socket
 *   or OpenAI Realtime); on the watch's path, Live calls do not count.
 * - `conversationEngine`: a chained call only on Deepgram for both speech
 *   roles, the one chained engine the iOS app has.
 * - `supportsTts`: withheld when an app would otherwise infer a call it
 *   cannot make from `configured` and `supportsTts`.
 *
 * To remove once the oldest supported iOS and watch builds read
 * `capabilities`: delete this file, its spread in `routes/voice.ts` and the
 * Voice tab's iOS hint. (The `/api/stt` alias stays: dashboards use it too.)
 */

/** The speech-to-text wire protocols the shipped apps open (iOS `VoiceSttProtocol`). */
const MOBILE_STT_PROTOCOLS: readonly SttProtocol[] = ['deepgram', 'openai-realtime']

/** The shipped iOS chained engine speaks only Deepgram's two sockets. */
export function supportsMobileChainedCall({ stt, tts }: VoiceRouting): boolean {
  return stt === 'deepgram' && tts === 'deepgram'
}

export interface MobileConfiguredFields {
  configured: boolean
  conversationEngine: VoiceConversationEngine | null
  supportsTts: boolean
}

export function mobileConfiguredFields({ routing, sttProtocol, tts, engine, live, watch }: {
  routing: VoiceRouting
  /** The ready dictation connection's protocol, if one is ready. */
  sttProtocol: SttProtocol | undefined
  /** Whether read-aloud is ready. */
  tts: boolean
  /** The conversation engine `capabilities` reports. */
  engine: VoiceConversationEngine | null
  /** Whether a Live connection is ready. */
  live: boolean
  /** The watch's `/api/stt/configured`, which asks about dictation alone. */
  watch: boolean
}): MobileConfiguredFields {
  const dictation = !!sttProtocol && MOBILE_STT_PROTOCOLS.includes(sttProtocol)
  const conversationEngine = engine === 'chained' && !supportsMobileChainedCall(routing) ? null : engine
  const configured = dictation || (live && !watch)
  return { configured, conversationEngine, supportsTts: tts && (!configured || !!conversationEngine) }
}
