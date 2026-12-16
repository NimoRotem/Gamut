import { and, desc, eq, isNull, max, or, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/sqlite-core'
import { z } from 'zod'
import { appState, defineNamespace, digestKeyPart } from '../app-state'
import { outboundSessionFlagPath } from '../agent-integrations/delivery-schema'
import { db } from '../db'
import { inList } from '../db/bound-parameters'
import { batch, changesOf } from '../db/batch'
import { chatIntegrations as installations, chatIntegrationSessions as sessions, integrationDeliveries as deliveries } from '../db/schema'
import { teamsExternalId, teamsChatScope, teamsScopeId, teamsThreadRoot, type TeamsActivity } from './teams-activity'
import { parseTeamsData, teamsInstallationDataSchema, teamsReferenceSchema, type InstalledTeam, type TeamsReference } from './teams-reference-schema'
import { TeamsRequestError, type TeamsApi } from './teams-api'

const sessionReference = sql<string>`json_extract(${sessions.providerData}, '$.reference')`
const pendingReference = sql<string>`json_extract(${deliveries.envelope}, '$.route.sessionReference')`
const unfinished = ['pending', 'preparing', 'sending'] as const
// Discovery always queries Teams. A subsequent send can use the channel ID it just returned.
const channelIds = defineNamespace({ name: 'cache:teams-channels', consistency: 'eventual',
  schema: z.array(z.string()), expiry: { ttlMs: 60_000, onUpdate: 'reset' } })

export class TeamsConversationStore {
  constructor(readonly integrationId: string, private tenantId: string, private appId: string, private api: Pick<TeamsApi, 'listChannels'>) {}

  private get installation() {
    return and(eq(installations.id, this.integrationId), eq(installations.provider, 'teams'),
      sql`lower(json_extract(${installations.config}, '$.tenantId')) = ${this.tenantId}
        and lower(json_extract(${installations.config}, '$.appId')) = ${this.appId}`)
  }

  private async teamState() {
    const row = await db.select({ data: installations.providerData }).from(installations).where(this.installation).get()
    if (!row) throw new Error('Teams installation is unavailable')
    const state = row.data ? parseTeamsData(teamsInstallationDataSchema, row.data) : null
    return { data: row.data, teams: state && state.appId === this.appId && state.tenantId === this.tenantId ? state.teams : [] }
  }

  /** Multiple teams can install or upgrade the app at the same time. Never overwrite a sibling installation. */
  async updateTeam(id: string, team?: InstalledTeam) {
    for (;;) {
      const { data, teams } = await this.teamState()
      const current = teams.find(t => t.id === id)
      if ((!team && !current) || (team && current?.serviceUrl === team.serviceUrl && (!team.name || current.name === team.name))) return
      const next = teams.filter(t => t.id !== id)
      if (team) next.push({ ...team, name: team.name || current?.name })
      const value = teamsInstallationDataSchema.parse({ tenantId: this.tenantId, appId: this.appId, teams: next })
      const matched = await db.update(installations).set({ providerData: JSON.stringify(value) }).where(and(this.installation,
        data === null ? isNull(installations.providerData) : eq(installations.providerData, data))).run()
      if (changesOf(matched)) return
    }
  }

  private cacheKey(teamId: string) {
    return channelIds.key(this.integrationId, this.tenantId, this.appId, digestKeyPart(teamId))
  }

  async channels() {
    const { teams } = await this.teamState()
    const channels = []
    for (const team of teams) {
      try {
        const listing = await this.api.listChannels(team.serviceUrl, team.id)
        await appState().set(this.cacheKey(team.id), listing.map(channel => channel.id))
        for (const channel of listing) {
          const name = channel.name || (channel.id === team.id ? 'General' : 'Teams channel')
          channels.push({ id: teamsExternalId('channel', channel.id), scopeId: channel.id, team, name: teams.length > 1 && team.name ? team.name + ' / ' + name : name })
        }
      } catch (error) {
        // A missed uninstall must not block discovery in the bot's other teams.
        if (!(error instanceof TeamsRequestError) || (error.status !== 403 && error.status !== 404)) throw error
        await appState().delete(this.cacheKey(team.id))
      }
    }
    return channels
  }

  private sameIdentity(ref: typeof sessionReference) {
    return sql`json_extract(${ref}, '$.appId') = ${this.appId} and json_extract(${ref}, '$.tenantId') = ${this.tenantId}`
  }

  async remember(a: TeamsActivity, sender: string, displayName?: string) {
    const teamId = a.channelData?.team?.id ?? a.channelData?.teamsTeamId
    const threadRoot = teamsThreadRoot(a)
    const ref = teamsReferenceSchema.parse({
      tenantId: this.tenantId, appId: this.appId, scopeType: a.conversation.conversationType, scopeId: teamsScopeId(a),
      conversationId: a.conversation.id, serviceUrl: a.serviceUrl, originatorId: sender,
      ...(teamId && { teamId }), ...(threadRoot && { threadRoot }), ...(displayName && { displayName }),
    })
    const chatId = teamsExternalId(ref.scopeType, ref.scopeId, ref.threadRoot)
    // The first delivery carries the address until the host creates the session. Later activities refresh
    // the active mapping, preserving the original sender for cards without an explicit respondent.
    const updated = sql`json_set(json(${JSON.stringify(ref)}), '$.originatorId', coalesce(
      case when ${this.sameIdentity(sessionReference)} then json_extract(${sessionReference}, '$.originatorId') end, ${sender}))`
    await db.update(sessions).set({ providerData: sql`json_set(
      case when ${sessionReference} is null or ${this.sameIdentity(sessionReference)}
        then coalesce(${sessions.providerData}, '{}') else '{}' end, '$.reference', ${updated})` })
      .where(and(eq(sessions.integrationId, this.integrationId), eq(sessions.externalChatId, chatId), isNull(sessions.archivedAt))).run()
    return ref
  }

  async reference(chatId: string): Promise<Omit<TeamsReference, 'originatorId'> & { originatorId?: string }> {
    const session = await db.select({ ref: sessionReference }).from(sessions)
      .where(and(eq(sessions.integrationId, this.integrationId), eq(sessions.externalChatId, chatId), this.sameIdentity(sessionReference)))
      .orderBy(desc(sessions.createdAt)).limit(1).get()
    if (session) return parseTeamsData(teamsReferenceSchema, session.ref)
    // Acknowledgements, pre-session notices, and the very first reply can precede creation of the session row.
    const pending = await db.select({ ref: pendingReference }).from(deliveries).where(and(eq(deliveries.integrationId, this.integrationId),
      eq(deliveries.externalId, chatId), this.sameIdentity(pendingReference),
      or(inList(deliveries.state, unfinished), inList(deliveries.noticeState, ['pending', 'sending']))))
      .orderBy(desc(deliveries.createdAt)).limit(1).get()
    if (pending) return parseTeamsData(teamsReferenceSchema, pending.ref)
    const scope = teamsChatScope(chatId)
    if (scope && !chatId.includes('|')) {
      const scopeId = Buffer.from(chatId.split(':')[2], 'base64url').toString('utf8')
      if (scope === 'channel') {
        const { teams } = await this.teamState()
        const cached = await appState().getMany(teams.map(team => this.cacheKey(team.id)))
        const team = teams.find((team, i) => team.id === scopeId || cached[i]?.value.includes(scopeId))
          ?? (await this.channels()).find(channel => channel.id === chatId)?.team
        if (team) return { tenantId: this.tenantId, appId: this.appId, scopeType: scope, scopeId,
          conversationId: scopeId, serviceUrl: team.serviceUrl, teamId: team.id }
      } else {
        // A threaded personal/group chat may have received its first mention in a child thread.
        const row = await db.select({ ref: sessionReference }).from(sessions).where(and(eq(sessions.integrationId, this.integrationId),
          this.sameIdentity(sessionReference), sql`json_extract(${sessionReference}, '$.scopeId') = ${scopeId}
            and json_extract(${sessionReference}, '$.scopeType') = ${scope}`)).orderBy(desc(sessions.createdAt)).limit(1).get()
        if (row) return { ...parseTeamsData(teamsReferenceSchema, row.ref), conversationId: scopeId, threadRoot: undefined }
      }
    }
    throw new Error('Teams conversation is no longer available')
  }

  /** Adopt an authenticated old DM address for an outbound file's new mapping.
   * Check its source again in the write so an uninstall racing session creation wins. */
  async attachOutboundPersonalReference(chatId: string, ensureSession: (chatId: string) => Promise<string>) {
    const ref = teamsReferenceSchema.parse(await this.reference(chatId))
    if (ref.scopeType !== 'personal') throw new Error('Teams file consent requires a personal conversation')
    const sessionId = await ensureSession(chatId)
    const source = alias(sessions, 'source_session')
    const sourceRef = sql<string>`json_extract(${source.providerData}, '$.reference')`
    const trusted = db.select({ id: source.id }).from(source).where(and(
      eq(source.integrationId, this.integrationId), this.sameIdentity(sourceRef),
      sql`json_extract(${sourceRef}, '$.scopeId') = ${ref.scopeId} and json_extract(${sourceRef}, '$.scopeType') = 'personal'
        and json_extract(${sourceRef}, '$.originatorId') = ${ref.originatorId} and json_extract(${sourceRef}, '$.serviceUrl') = ${ref.serviceUrl}`,
      ref.threadRoot ? eq(source.externalChatId, chatId) : undefined,
    ))
    await db.update(sessions).set({ providerData: sql`json_set(coalesce(${sessions.providerData}, '{}'),
      '$.reference', json(${JSON.stringify(ref)}), ${outboundSessionFlagPath}, json('true'))` })
      .where(and(eq(sessions.integrationId, this.integrationId), eq(sessions.externalChatId, chatId),
        eq(sessions.sessionId, sessionId), isNull(sessions.archivedAt), sql`${sessionReference} is null`,
        sql`exists (${trusted.getSQL()})`)).run()
  }

  async destinations(personal: boolean, userId?: string) {
    const scopeId = sql<string>`json_extract(${sessionReference}, '$.scopeId')`
    const originatorId = sql<string>`json_extract(${sessionReference}, '$.originatorId')`
    const name = sql<string | null>`json_extract(${sessionReference}, '$.displayName')`
    const scope = personal ? 'personal' : 'groupChat'
    const rows = await db.select({ scopeId, userId: originatorId, name, latest: max(sessions.createdAt) }).from(sessions)
      .where(and(eq(sessions.integrationId, this.integrationId), this.sameIdentity(sessionReference),
        sql`json_extract(${sessionReference}, '$.scopeType') = ${scope}`,
        userId ? eq(originatorId, userId) : undefined))
      .groupBy(personal ? originatorId : scopeId).orderBy(name, scopeId).limit(201).all()
    return rows.map(row => ({ ...row, id: teamsExternalId(scope, row.scopeId) }))
  }

  async uninstall(scopeId: string, teamId?: string, channelOnly = false) {
    if (teamId) {
      await appState().delete(this.cacheKey(teamId))
      if (!channelOnly) await this.updateTeam(teamId)
    }
    const matches = (ref: typeof sessionReference) => and(this.sameIdentity(ref), or(
      sql`json_extract(${ref}, '$.scopeId') = ${scopeId}`, teamId && !channelOnly ? sql`json_extract(${ref}, '$.teamId') = ${teamId}` : undefined))
    await batch([
      db.update(sessions).set({ providerData: sql`json_remove(${sessions.providerData}, '$.reference', '$.cards', ${outboundSessionFlagPath})` })
        .where(and(eq(sessions.integrationId, this.integrationId), matches(sessionReference))),
      db.update(deliveries).set({ state: 'cancelled', owner: null, noticeState: 'none', envelope: null, updatedAt: new Date() })
        .where(and(eq(deliveries.integrationId, this.integrationId), matches(pendingReference),
          or(inList(deliveries.state, unfinished), inList(deliveries.noticeState, ['pending', 'sending'])))),
    ])
  }
}
