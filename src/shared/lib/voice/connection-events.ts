import { globalFeed } from '../notifications/global-feed'
import { VOICE_CONNECTIONS_CHANGED } from './connection-types'

/**
 * Tell open Settings → Voice pages that a connection changed by itself (a
 * download moved on or failed), so they refetch rather than poll. With
 * `capabilities`, what members can use changed too (a model landed or went),
 * and every client refreshes its voice capabilities. A hint only: it carries
 * nothing, and a client that misses it refetches on its next visit.
 */
export function announceVoiceConnectionChange({ capabilities = false }: { capabilities?: boolean } = {}): void {
  globalFeed.publish({ type: VOICE_CONNECTIONS_CHANGED, capabilities })
}
