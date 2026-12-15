import { and, eq, isNull } from 'drizzle-orm'
import { db } from '../db'
import { remoteMcpServers, type RemoteMcpServer } from '../db/schema'
import { background } from '../background'
import { revokeMcpTokens } from './oauth-revocation'

/**
 * Applies an update that replaces a server's OAuth grant with a manual token
 * or no auth, then revokes the grant it replaced. The grant's tokens and
 * endpoints go. Keep the registration only for the same OAuth target. The write
 * is conditional on the grant read, so a refresh that lands in between is read
 * again and its pair is the one revoked.
 */
export async function replaceOAuthGrant(id: string, updates: Partial<typeof remoteMcpServers.$inferInsert>, grant: RemoteMcpServer): Promise<void> {
  for (let current: RemoteMcpServer | undefined = grant; current;) {
    const keepClient = (updates.authType ?? current.authType) === 'oauth' && (updates.url ?? current.url) === current.url
    const [written] = await db.update(remoteMcpServers)
      .set({
        accessToken: null,
        ...updates,
        ...(keepClient ? {} : { oauthClientId: null, oauthClientSecret: null, oauthTokenAuthMethod: null, oauthIssuer: null }),
        oauthPendingFlowId: null,
        oauthStepUpScope: null,
        oauthRequestedScope: null,
        oauthGrantedScope: null,
        refreshToken: null,
        tokenExpiresAt: null,
        oauthTokenEndpoint: null,
        oauthResource: null,
        oauthRevocationEndpoint: null,
        oauthRevocationAuthMethod: null,
      })
      .where(and(
        eq(remoteMcpServers.id, id),
        current.refreshToken === null ? isNull(remoteMcpServers.refreshToken) : eq(remoteMcpServers.refreshToken, current.refreshToken),
      ))
      .returning({ id: remoteMcpServers.id })
    if (written) {
      background(revokeMcpTokens(current), { name: 'mcp-oauth.revoke-replaced-grant' })
      return
    }
    ;[current] = await db.select().from(remoteMcpServers).where(eq(remoteMcpServers.id, id)).limit(1)
  }
}
