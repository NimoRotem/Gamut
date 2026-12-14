import { randomBytes } from 'node:crypto'
import { z } from 'zod'
import { appState, defineNamespace, digestKeyPart } from '../../app-state'

/**
 * A dictation socket's credential: minted by `/api/voice/token` for a signed
 * in user, good once, for a minute, and naming the model to dictate with
 * (picked when it was minted, from that request's settings). The socket's
 * upgrade carries it in the query because a browser WebSocket cannot set
 * headers; consuming it on the upgrade means a URL that leaks into a log
 * opens nothing.
 */
const sttTokens = defineNamespace({
  name: 'voice:local-stt-token',
  consistency: 'strong',
  schema: z.object({ model: z.string() }),
  expiry: { ttlMs: 60_000, onUpdate: 'keep' },
})

export async function mintLocalSttToken(model: string): Promise<string> {
  const token = randomBytes(24).toString('base64url')
  const inserted = await appState().insertIfAbsent(sttTokens.key(digestKeyPart(token)), { model })
  if (!inserted.inserted) throw new Error('Could not mint a dictation token')
  return token
}

/** The model the token was minted for, once; null when it is unknown, used or expired. */
export async function consumeLocalSttToken(token: string): Promise<{ model: string } | null> {
  const result = await appState().consume(sttTokens.key(digestKeyPart(token)))
  return result.consumed ? result.entry.value : null
}
