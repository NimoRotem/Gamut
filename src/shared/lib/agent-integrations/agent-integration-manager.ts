import { auditRuleDecision } from '@shared/lib/proxy/rules/audit-events'
import { IntegrationDeliveryQueue, DeliveryCancelled, PermanentDeliveryError, type DeliveryAttempt } from './delivery-queue'
import { hasOutboundSessionState, parseDeliveryEnvelope } from './delivery-schema'
import type { DeliveryRecord } from './delivery-store'
import { syncRemoteMcpAgents } from '../services/connection-sync-service'
/**
 * Application-wide integration lifecycle, serialized input, and actor sessions.
 * Families decide routing, authorization policy, context, and delivery. The
 * coordinator owns subscriptions, runtime invocation, recovery, and persistence.
 * Each (installation ID, family-resolved external ID) owns one active session.
 */

import { IntegrationAuthorizationWatch, type IntegrationAuthorizationEvent } from './authorization-events'
import { containerPendingInputsSchema, integrationRequestEventSchema } from './runtime-schema'
import { IntegrationNeedsAttentionError, type AgentIntegration } from './agent-integration'
import type { AgentIntegrationRecord, IntegrationStatus, IntegrationInputEvent, IntegrationInputResult, IntegrationRoute, IntegrationSessionContext, IntegrationOutput, IntegrationResponseEvent, PreparedIntegrationInput } from './types'
import { agentIntegrationRegistry, type AgentIntegrationRegistry } from './registry'
import type { IntegrationProviderSetup } from './setup-types'
import { integrationRelays } from './relay-transport'
import type { IntegrationRelayHost, IntegrationTransport } from './transport'
import { type AgentReference, agents, type AgentOperations, type SessionEvent } from '@shared/lib/agent-actor'
import { answeredWayLabel, pickLoginWay } from '@shared/lib/browser-vault/login-host'
import { deliveryFailure } from '@shared/lib/agent-actor/delivery-errors'
import type { CreateSessionOptions, MessageOrigin } from '@shared/lib/container/types'
import {
  listStartupIntegrations,
  listIntegrations,
  getIntegration,
  updateIntegrationStatus,
  getIntegrationSession,
  getIntegrationSessionBySessionId,
  createIntegrationSession,
  updateIntegrationSessionName,
  archiveIntegrationSession,
  touchIntegrationSession,
  listIntegrationSessions,
  resolveActiveSession,
  getLastDisplayName,
} from './store'
import { runWithOptionalUser } from '@shared/lib/platform-attribution'
import { getRequestUserId } from '@shared/lib/platform-attribution/request-context'
import { captureException, addErrorBreadcrumb } from '@shared/lib/error-reporting'
import { background } from '@shared/lib/background'
import { PassTask, Task, taskManager, type Service, type TaskResult } from '@shared/lib/background-work'
import { restoreStreamPayloadSchema, type RestoreStreamPayload } from './restore-stream-schema'
import { recordIntegrationMessage } from '@shared/lib/services/agent-integration-message-service'
import type { IntegrationMessageDisplay, IntegrationMessagePresentation } from './message-display-schema'
import { sentMessageDisplay } from './sent-message-display'
import { buildOutboundChatNotice } from '@shared/lib/utils/outbound-chat-message'
import { continuationPrompt } from './continuation-prompt'
import { answerSetupRequests } from './setup-request'
import { setupProviderSchema } from './finished-setup-schema'
import { clearCompletedChannel } from './finished-setup'
import { toPublicAgentIntegration } from './serialization'
// ── Sentry helpers ─────────────────────────────────────────────────────

const COMPONENT = 'agent-integration'

function reportError(
  err: unknown,
  operation: string,
  extra?: Record<string, unknown>,
  level?: 'error' | 'warning',
): void {
  captureException(err, {
    tags: { component: COMPONENT, operation },
    extra,
    level,
  })
}

/** Who sent an integration's message and where, as its session's context holds it. */
export function integrationContext(integration: AgentIntegrationRecord, input: PreparedIntegrationInput): MessageOrigin {
  const name = input.display?.request?.author?.name
  const provider = setupProviderSchema.safeParse(integration.provider)
  return { sender: { type: 'human', ...(name ? { name } : {}) }, ...(provider.success ? { channel: provider.data } : {}) }
}

function breadcrumb(message: string, data?: Record<string, unknown>): void {
  addErrorBreadcrumb({ category: COMPONENT, message, data })
}

// ── Constants ───────────────────────────────────────────────────────────

const HEALTH_CHECK_INTERVAL_MS = 5 * 60 * 1000
const HEALTH_CHECK_ERROR_THRESHOLD_MS = 5 * 60 * 1000
const RETRYABLE_STATUSES = new Set(['active', 'error'])
const RECONNECT_BASE_DELAY_MS = 30 * 1000
const RECONNECT_MAX_DELAY_MS = 15 * 60 * 1000

// Equal-jitter exponential backoff, so integrations that failed together don't retry together.
export function integrationRetryDelayMs(failures: number): number {
  const step = Math.min(RECONNECT_BASE_DELAY_MS * 2 ** (failures - 1), RECONNECT_MAX_DELAY_MS)
  return step / 2 + Math.random() * (step / 2)
}

// ── Types ───────────────────────────────────────────────────────────────

interface OutboundReceipt {
  message: string
  context?: string
  title?: string | null
  presentation?: IntegrationMessagePresentation
  replyTarget?: IntegrationSessionContext['replyTarget']
}

/** Integration-level connection: one connector per integration. */
interface IntegrationConnection {
  connector: AgentIntegration
  integration: AgentIntegrationRecord
  eventUnsubscribe: (() => void) | null
  errorUnsubscribe: (() => void) | null
}

interface ManagedSession {
  agent?: AgentReference
  connector: AgentIntegration
  integration: AgentIntegrationRecord
  chatId: string
  sessionId?: string
  context: IntegrationSessionContext
  sseUnsubscribe: (() => void) | null
  recovery?: Promise<void>
  recovered?: boolean
  recoveryClears?: number
  recoveryReported?: boolean
  /** The job of a recovery retry that is scheduled. */
  recoveryWake?: string
  /** The last output check `sessionId` passed, for the text deltas right behind it (see streamAccess). */
  outputAccess?: { sessionId: string; integration: AgentIntegrationRecord; checkedAt: number }
}

/** A context's routing fields, with `update` applied: what a connector delivers by. */
function routing(source: IntegrationSessionContext, update: Partial<Pick<IntegrationSessionContext, 'integration' | 'sessionId'>> = {}): IntegrationSessionContext {
  const { integration, externalId, sessionId, interactionId, replyTarget } = source
  return { integration, externalId, sessionId, interactionId, replyTarget, ...update }
}

/** Another go at reattaching a chat's session, after one failed. Process-local, like the session it restores. */
class RestoreStreamTask extends Task<RestoreStreamPayload> {
  readonly type = 'agent-integrations.restore-stream'
  readonly payloadSchema = restoreStreamPayloadSchema

  constructor(private readonly restore: (payload: RestoreStreamPayload) => Promise<unknown>) {
    super()
  }

  async execute(payload: RestoreStreamPayload): Promise<TaskResult<RestoreStreamPayload>> {
    await runWithOptionalUser(payload.actingUserId, () => this.restore(payload))
    return { kind: 'done' }
  }
}

// ── Manager ─────────────────────────────────────────────────────────────

export class AgentIntegrationManager implements Service {
  readonly id = 'agent-integrations'
  readonly phase = 'background' as const
  readonly startupIo = true
  constructor(
    private readonly registry: AgentIntegrationRegistry = agentIntegrationRegistry,
    /** The webhook relay for one connection, or null while the host has none available. */
    private readonly relayHost: (integrationId: string) => IntegrationRelayHost | null = (integrationId) => integrationRelays.hostFor(integrationId),
  ) {}

  private readonly deliveries = new IntegrationDeliveryQueue({
    connectedIds: () => this.isRunning ? [...this.connections.keys()].filter(id => !this.pausedIds.has(id) && this.connections.get(id)?.connector.isConnected()) : [],
    dispatch: (row, attempt) => {
      const { event, route } = parseDeliveryEnvelope(row.envelope)
      return this.enqueueMessage(row.integrationId, event, route, attempt)
    },
    reconcile: async row => {
      const integration = await getIntegration(row.integrationId)
      if (!integration || !row.sessionId) return false
      const actor = await agents.require(integration.agentSlug)
      // A persisted user entry with our UUID is positive runtime acceptance.
      // Never infer rejection from an absent entry or an unavailable container.
      const entry = await actor.messages.findLastEntry(row.sessionId, { kind: 'user', uuid: row.id })
      return !!entry
    },
    notice: (row, beforeSend) => this.deliverFailureNotice(row, beforeSend),
  })

  // Not waited for, so a pass does not count as running until it settles: a
  // connect that hangs holds up its own integration (`reconcilingIds`), never
  // the later passes that look after all the others.
  private readonly healthCheckTask = new PassTask('agent-integrations.health-check', async () => {
    background(this.runHealthChecks().catch((err) => {
      console.error('[AgentIntegrationManager] Health check error:', err)
      reportError(err, 'health-check')
    }), { name: 'integration-manager.health-check' })
  })
  private readonly restoreStreamTask = new RestoreStreamTask(({ integrationId, externalId, generation, sessionId }) =>
    this.recoverSessionContext(integrationId, externalId, generation, sessionId)
      .catch(error => reportError(error, 'restore-stream', { integrationId })))
  readonly tasks = [this.healthCheckTask, this.restoreStreamTask, ...this.deliveries.tasks]

  private async deliverFailureNotice(row: DeliveryRecord, beforeSend: () => Promise<void>): Promise<void> {
    const { route } = parseDeliveryEnvelope(row.envelope)
    const integration = await getIntegration(row.integrationId)
    const connector = this.connections.get(row.integrationId)?.connector
    if (!integration || !connector) throw new DeliveryCancelled()
    const context = { integration, externalId: route.externalId, interactionId: route.interactionId,
      replyTarget: route.replyTarget, sessionId: row.sessionId ?? undefined }
    if (!(await connector.isAllowed(context))) {
      await this.deliveries.cancel(row.integrationId, route.externalId)
      throw new DeliveryCancelled()
    }
    // Rotation does not invalidate a failure's original reply destination.
    // Explicit resets/revocations cancel the durable rows themselves.
    await beforeSend()
    if (this.connections.get(row.integrationId)?.connector !== connector || !connector.isConnected()) throw new DeliveryCancelled()
    await connector.deliver(context, { type: 'message', inputId: row.eventId,
      text: row.state === 'uncertain'
        ? 'I could not confirm whether your message reached the agent, so I have not sent it again. Please check the conversation before retrying.'
        : 'I could not deliver your message to the agent after retrying. Please try again.' })
  }

  // Integration-level: one connector per integration
  private connections: Map<string, IntegrationConnection> = new Map()
  // Per-chat session: one streaming context per (integrationId, externalId),
  // held while the chat's session runs. A chat whose session is idle is only
  // its row: `sessionStarted` finds it again by the session.
  private chatSessions: Map<string, ManagedSession> = new Map() // key: `${integrationId}:${chatId}`
  private isRunning = false
  // Authorization hints for each integration from its first connect attempt until it is removed or the manager stops.
  private authorization?: IntegrationAuthorizationWatch
  private disconnectedSince: Map<string, number> = new Map()
  private consecutiveFailures: Map<string, number> = new Map()
  private retryTimers: Map<string, ReturnType<typeof setTimeout>> = new Map()
  // Integrations with a rebuild in flight. Reconcile passes (5-min tick, resume,
  // resume follow-ups) can overlap when a connect hangs; this keeps any one
  // integration from being torn down by one pass while another is mid-connect.
  private reconcilingIds: Set<string> = new Set()
  // Setups waiting on someone outside Gamut with a provider check in flight: a stuck check holds up only its own setup.
  private finishingIds: Map<string, Promise<void>> = new Map()
  // Setups whose last check failed: reported once until a check succeeds.
  private failedFinishIds: Set<string> = new Set()
  // Per-integration lifecycle generation. Every PUBLIC lifecycle mutation
  // (add/remove/pause/resume — and config update, which is remove+add) bumps
  // it; background work (rebuilds, in-flight connects) captures the value up
  // front and treats any change as CANCELLATION. A rebuild spans two await
  // gaps (teardown, connect) and a user operation landing in either used to
  // let the rebuild reconnect from its stale row snapshot — resurrecting a
  // paused integration or restoring pre-update credentials — and clobber the
  // status the user's operation just wrote.
  private generations: Map<string, number> = new Map()
  // The row version of the copy each connect in flight holds, from the moment
  // it starts until its connector lands in `connections` or it gives up.
  private connecting = new Map<string, { version: number }>()
  // The newest authorization loss heard per integration, by row version.
  private lostVersions = new Map<string, number>()
  // Invalidate connects immediately, then serialize status writes so an already
  // executing resume/error write cannot land after a completed pause.
  private pausedIds = new Set<string>()
  private statusWrites = new Map<string, Promise<unknown>>()
  // Bumped synchronously each time a chat session is cleared (see noteSessionClear).
  private sessionClears = 0
  // Session row ids whose clear has begun (see noteSessionClear); the row may
  // still read as active until the archive lands.
  private clearedSessionRows = new Set<string>()
  // Bumped synchronously each time a session starts a turn (see sessionStarted).
  private sessionStarts = 0
  // In-flight system-resume pass; concurrent reconnectAll calls coalesce onto it.
  private resumeReconcile: Promise<void> | null = null
  // A resume arrived while a pass was in flight: run one more FORCE pass when
  // the current one finishes (its follow-ups are force:false, and the second
  // wake's sockets are suspect again — isConnected() can read stale-true).
  private resumeQueued = false
  // Follow-up delays after the resume force pass, while anything is still down.
  private static readonly RESUME_RETRY_DELAYS_MS = [15_000, 30_000, 60_000]
  // How long an output check a session passed stands for the text deltas behind it.
  // A chat shows streamed text at most once in this long (STREAM_UPDATE_MS).
  private static readonly DELTA_ACCESS_REUSE_MS = 1_000
  // Upper bound on waiting for an old connector to tear down before rebuilding.
  private static readonly DISCONNECT_TIMEOUT_MS = 5_000
  // Per-(integration,chat) serialized tail promise. Entries self-evict once their
  // chain settles (see scheduleQueueEviction), so the map stays bounded.
  private messageQueues: Map<string, Promise<void>> = new Map()
  // A provider-accepted receipt still owns its destination across reconnects.
  private pendingReceipts = new Map<string, Promise<void>>()
  private lastSessionTouch: Map<string, number> = new Map()
  // Per chat: the runtime session the next new one continues from. Rotation
  // archives the old row first, so this outlives a failed attempt for its
  // retry. Dropped once the new session is mapped, or on an explicit reset.
  private replacedSessions: Map<string, string> = new Map()

  private async context(integrationId: string, externalId: string): Promise<IntegrationSessionContext | undefined> {
    const integration = await getIntegration(integrationId)
    return integration ? { integration, externalId } : undefined
  }

  private async isAllowed(integrationId: string, externalId: string): Promise<boolean> {
    const context = await this.context(integrationId, externalId)
    return !!context && !!(await this.connections.get(integrationId)?.connector.isAllowed(context))
  }

  /**
   * The installation as stored now, if `externalId` may still receive its
   * session's output; nothing otherwise. One read of the row: the connector's
   * policy decides from it instead of reading it again.
   */
  private async outputAccess(integrationId: string, externalId: string): Promise<AgentIntegrationRecord | undefined> {
    const connector = this.connections.get(integrationId)?.connector
    if (!connector) return
    const integration = await getIntegration(integrationId)
    if (!integration || !(await connector.isAllowed({ integration, externalId }, { current: true }))) return
    return integration
  }

  /**
   * `outputAccess` for one event of the session a chat follows. Text deltas
   * arrive tens a second, so one that follows a check its session passed less
   * than DELTA_ACCESS_REUSE_MS ago is delivered on that check, with what it
   * read; every other event reads, and so does the first delta after the
   * bound. Access that ends in the database alone (a write from another
   * process, or the moment before this one's teardown) therefore stops a
   * streaming reply within the bound, and everything else at the next event.
   * The check lives on the live session and no longer than it: a chat that is
   * torn down or re-pointed starts from a read.
   */
  private async streamAccess(session: ManagedSession, sessionId: string, event: unknown): Promise<AgentIntegrationRecord | undefined> {
    const held = session.outputAccess
    const now = Date.now()
    if ((event as { type?: string } | null)?.type === 'stream_delta' && held?.sessionId === sessionId
      && now >= held.checkedAt && now - held.checkedAt < AgentIntegrationManager.DELTA_ACCESS_REUSE_MS) return held.integration
    session.outputAccess = undefined
    const integration = await this.outputAccess(session.integration.id, session.chatId)
    // Dated from before the read, so the bound holds however long the read took.
    if (integration) session.outputAccess = { sessionId, integration, checkedAt: now }
    return integration
  }

  private async deliver(integrationId: string, externalId: string, output: IntegrationOutput, sessionId?: string): Promise<void> {
    const connector = this.connections.get(integrationId)?.connector
    const context = await this.context(integrationId, externalId)
    if (!connector || !context || !(await connector.isAllowed(context))) return
    const managed = this.chatSessions.get(this.getChatSessionKey(integrationId, externalId))
    const routed = managed && (!sessionId || managed.sessionId === sessionId) ? managed.context : context
    await connector.deliver(routing(routed, { integration: context.integration, sessionId: sessionId ?? routed.sessionId }), output)
  }


  getDefinition(provider: string) { return this.registry.getDefinition(provider) }

  // ── Lifecycle ───────────────────────────────────────────────────────

  async start(): Promise<void> {
    try {
      await this.startIntegrations()
    } catch (error) {
      reportError(error, 'startup')
      throw error
    }
  }

  private async startIntegrations(): Promise<void> {
    if (this.isRunning) return
    this.isRunning = true
    this.authorization = new IntegrationAuthorizationWatch(change =>
      // Only a loss tears down, and only once the row still says so.
      change.type === 'authorization_lost' ? this.authorizationLost(change).catch(error => reportError(error, 'authorization-lost', { integrationId: change.integrationId })) : Promise.resolve())

    await this.deliveries.start()
    const integrations = await listStartupIntegrations()
    // Before any connect: the rows were all read now, and are connected one at a time.
    for (const integration of integrations) this.authorization?.watch(integration.id)

    for (const integration of integrations) {
      const generation = this.bumpGeneration(integration.id)
      try {
        const connected = await this.connectIntegration(integration, generation)
        // Clear error status on successful reconnect
        if (connected && integration.status === 'error') {
          try { await this.writeStatus(integration.id, generation, 'active', null) } catch { /* best-effort */ }
        }
      } catch (err) {
        // A pause or stop() that cancelled this connect owns the row now: report nothing.
        if (!this.isRunning || this.generationOf(integration.id) !== generation) continue
        console.error(`[AgentIntegrationManager] Failed to connect integration ${integration.id}:`, err)
        reportError(err, 'start-connect', { integrationId: integration.id, provider: integration.provider, agentSlug: integration.agentSlug })
        // This outage is reported and announced here; the retries count on from it.
        this.consecutiveFailures.set(integration.id, 1)
        try { await this.writeStatus(integration.id, generation, 'error', err instanceof Error ? err.message : String(err)) } catch { /* best-effort */ }
        this.scheduleRetry(integration.id, generation, 1)
        // A failure a person must fix is announced with its reason when its retry pauses it.
        if (!(err instanceof IntegrationNeedsAttentionError)) this.emitNotification(integration, 'error', 'Connection lost')
      }
    }

    await taskManager().ensureEvery(this.healthCheckTask.type, this.healthCheckTask.spec, { intervalMs: HEALTH_CHECK_INTERVAL_MS })
    // An owner may have approved while the host was off; the pass's first tick is a full interval away.
    background(this.finishWaitingSetups().catch(error => reportError(error, 'finish-setup')), { name: 'integration-manager.finish-setups-at-start' })

    // Positive start signal: startup.ts only logs start() FAILURES, so without
    // this a dead manager is indistinguishable from a healthy idle one.
    console.log(`[AgentIntegrationManager] Started (${integrations.length} startup integration(s))`)
  }

  stop(): void {
    this.deliveries.stop()
    this.authorization?.close()
    this.authorization = undefined
    background(taskManager().cancel(this.healthCheckTask.type), { name: 'integration-manager.cancel-health-check' })

    // Clean up all chat session SSE subscriptions
    for (const [, session] of this.chatSessions) {
      this.stopSession(session)
    }
    this.chatSessions.clear()

    // Disconnect all integrations (fire-and-forget: stop() is shutdown-path sync)
    for (const [, conn] of this.connections) {
      background(this.disconnectConnection(conn), { name: 'integration-manager.disconnect' })
    }
    this.connections.clear()
    this.disconnectedSince.clear()
    this.consecutiveFailures.clear()
    for (const timer of this.retryTimers.values()) clearTimeout(timer)
    this.retryTimers.clear()
    this.reconcilingIds.clear()
    this.finishingIds.clear()
    this.failedFinishIds.clear()
    this.generations.clear()
    this.connecting.clear()
    this.lostVersions.clear()
    this.pausedIds.clear()
    this.sessionClears = 0
    this.sessionStarts = 0
    this.clearedSessionRows.clear()
    this.messageQueues.clear()
    this.pendingReceipts.clear()
    this.isRunning = false
  }

  private async authorizationLost(change: IntegrationAuthorizationEvent): Promise<void> {
    if (!this.isRunning) return
    // A copy of the row read at or before the loss's version holds the lost
    // authorization, whatever happened since: a connect that starts from one
    // now stands down (see connectIntegration).
    this.lostVersions.set(change.integrationId, Math.max(this.lostVersions.get(change.integrationId) ?? 0, change.version))
    const generation = this.generationOf(change.integrationId)
    const row = await getIntegration(change.integrationId)
    if (!this.isRunning || !row || !['disconnected', 'paused'].includes(row.status) || this.generationOf(row.id) !== generation) return
    // The lifecycle write already fenced the rejected credential. What runs the
    // lost authorization here is the copy this owner holds: its connection's,
    // or a connect's still in flight. One read after any later write (a config
    // edit leaves the row `disconnected` while it puts replacement credentials
    // in place) is not this loss's; one read before it is, even if an unrelated
    // write followed.
    const held = this.connections.get(row.id)?.integration.version ?? this.connecting.get(row.id)?.version
    if (held !== undefined && held > change.version) return
    // Ends the connection, and makes a connect in flight stand down.
    if (held !== undefined) this.bumpGeneration(row.id)
    await this.deliveries.cancel(row.id)
    this.disconnectedSince.delete(row.id)
    this.consecutiveFailures.delete(row.id)
    await this.teardownConnection(row.id)
    await this.syncMcpEnvironment(row)
  }

  // ── Lifecycle generations ───────────────────────────────────────────

  private bumpGeneration(id: string): number {
    // A retry belongs to the owner that scheduled it.
    this.cancelRetry(id)
    const next = (this.generations.get(id) ?? 0) + 1
    this.generations.set(id, next)
    return next
  }

  private generationOf(id: string): number {
    return this.generations.get(id) ?? 0
  }

  private async writeStatus(id: string, generation: number, ...update: [status: IntegrationStatus, error?: string | null, expectedConfig?: string]): Promise<boolean | undefined> {
    const previous = this.statusWrites.get(id) ?? Promise.resolve()
    const write = previous.catch(() => {}).then(async () => {
      if (this.generationOf(id) !== generation || (this.pausedIds.has(id) && update[0] !== 'paused')) return
      // A credential invalidation can originate outside this connector (MCP).
      // It must not be overwritten by an in-flight transport error/recovery.
      return updateIntegrationStatus(id, ...update)
    })
    this.statusWrites.set(id, write)
    try { return await write }
    finally { if (this.statusWrites.get(id) === write) this.statusWrites.delete(id) }
  }

  // ── Chat clears ─────────────────────────────────────────────────────

  /**
   * Recorded synchronously the moment a chat session clear begins. A restore
   * that issued its row lookup before the clear can otherwise get the
   * pre-clear row back after the clear has completed; a lookup that a clear
   * overlapped is repeated. Counted for the whole manager: a clear by session
   * id does not know its chat until it has looked the row up itself.
   */
  private noteSessionClear(rowId?: string): void {
    this.sessionClears += 1
    if (rowId) this.clearedSessionRows.add(rowId)
  }

  // ── Public API ──────────────────────────────────────────────────────

  async reconnectAll(): Promise<void> {
    if (!this.isRunning) return
    // Overlap guard: resume events can fire in quick bursts (short lid cycles);
    // racing two full teardown/rebuild passes produced concurrent connect/stop
    // on the same integration. Coalesce onto the in-flight pass — but queue one
    // more FORCE pass, because the in-flight pass's follow-ups are force:false
    // and can't be trusted to rebuild sockets the second sleep re-broke.
    if (this.resumeReconcile) {
      this.resumeQueued = true
      return this.resumeReconcile
    }

    console.log('[AgentIntegrationManager] Reconnecting all integrations (system resume)')
    this.resumeReconcile = (async () => {
      try {
        do {
          this.resumeQueued = false
          await this.reconcileIntegrations({ force: true })
          // The force pass races the network coming back up, so failures are
          // expected; they're no longer orphans, but the next regular tick is up
          // to 5 minutes out — too long right after opening the lid. Run a few
          // quick follow-ups while anything is still down.
          for (const delayMs of AgentIntegrationManager.RESUME_RETRY_DELAYS_MS) {
            if (this.resumeQueued) break // a fresh wake wants a full force pass instead
            if (!(await this.hasDisconnectedIntegrations())) break
            await new Promise<void>((resolve) => setTimeout(resolve, delayMs))
            if (!this.isRunning) return
            await this.reconcileIntegrations({ force: false, jumpRetries: true })
          }
        } while (this.resumeQueued && this.isRunning)
      } finally {
        this.resumeReconcile = null
        this.resumeQueued = false
      }
    })()
    return this.resumeReconcile
  }

  private async hasDisconnectedIntegrations(): Promise<boolean> {
    return (await listStartupIntegrations()).some(
      (i) => !(this.connections.get(i.id)?.connector.isConnected() ?? false),
    )
  }

  async addIntegration(id: string): Promise<void> {
    // Claim the integration before the read: a pause or removal that lands
    // while the row is being read must win, not be undone by this connect.
    const generation = this.bumpGeneration(id)
    const integration = await getIntegration(id)
    if (!integration) throw new Error(`Chat integration ${id} not found`)
    if (this.generationOf(id) !== generation || integration.status === 'paused') return
    // Setup/re-authorization can persist active credentials before calling add.
    // That explicit activation supersedes our prior local pause intent.
    this.pausedIds.delete(id)
    await this.connectIntegration(integration, generation)
  }

  async removeIntegration(id: string): Promise<void> {
    // Public removal (delete, pause, config update): this operation owns the
    // integration from here on — any in-flight background rebuild or connect
    // for the same id must cancel itself rather than resurrect it.
    this.bumpGeneration(id)
    this.authorization?.release(id)
    await this.deliveries.cancel(id)
    await this.teardownConnection(id)
  }

  /** Internal teardown: no generation bump — rebuilds tear down without ceding ownership. */
  private async teardownConnection(id: string): Promise<void> {
    // Remove all chat sessions for this integration
    for (const [key, session] of this.chatSessions) {
      if (key.startsWith(`${id}:`)) {
        this.stopSession(session)
        this.chatSessions.delete(key)
      }
    }
    // Remove the connection. The teardown is awaited (bounded) so a rebuild
    // can't start while the old socket is still live — gateways that allow one
    // connection per identity kick whichever side loses the race (the iMessage
    // code=4000 "replaced by another connection" fights).
    const conn = this.connections.get(id)
    if (conn) {
      this.connections.delete(id)
      let timer: ReturnType<typeof setTimeout> | undefined
      await Promise.race([
        this.disconnectConnection(conn),
        new Promise<void>((resolve) => { timer = setTimeout(resolve, AgentIntegrationManager.DISCONNECT_TIMEOUT_MS) }),
      ])
      clearTimeout(timer)
    }
    this.disconnectedSince.delete(id)
    this.consecutiveFailures.delete(id)
    this.cancelRetry(id)
    // Drop work tied to the old connection. Keep a destination's queue while
    // a receipt is pending so a reply on the new connection waits for its mapping.
    for (const key of this.messageQueues.keys()) {
      if ((key.startsWith(`${id}:`) || key.startsWith(`sse:${id}:`)) && !this.pendingReceipts.has(key)) {
        this.messageQueues.delete(key)
      }
    }
  }

  /**
   * Ensure a chat integration session exists for the given (integrationId, chatId).
   * If an active session already exists (and hasn't timed out), returns its sessionId.
   * Otherwise creates a lightweight session (no container, no agent response) and
   * returns the new sessionId.
   *
   * Used by provider actions that need a session before an inbound message, such as Teams file consent.
   */
  async ensureSession(integrationId: string, chatId: string): Promise<string> {
    const integration = await getIntegration(integrationId)
    if (!integration) throw new Error(`Chat integration ${integrationId} not found`)
    if (!(await this.registry.isAllowed({ integration, externalId: chatId }))) throw new Error(`Chat ${chatId} is not allowed for integration ${integrationId}`)

    const displayName = await getLastDisplayName(integrationId, chatId)
    const policy = this.registry.sessionPolicy(integration, { externalId: chatId, displayName: displayName ?? undefined })
    const existing = await resolveActiveSession(
      integrationId, chatId, policy.timeoutHours,
      (archivedId) => {
        background(this.teardownManagedSession(integrationId, chatId), { name: 'integration-manager.teardown-session' })
        this.lastSessionTouch.delete(archivedId)
      },
    )
    if (existing) return existing.sessionId

    const actor = await agents.require(integration.agentSlug)

    const sessionId = crypto.randomUUID()
    await actor.sessions.register(sessionId, policy.name)
    // No runtime session yet: the first inbound message replaces this one
    // (it is gone from the container) and carries the lineage forward.
    await actor.sessions.updateMetadata(sessionId, {
      ...policy.metadata,
      isAgentIntegrationSession: true,
      agentIntegrationId: integration.id,
      ...(integration.createdByUserId ? { createdByUserId: integration.createdByUserId } : {}),
    })

    await createIntegrationSession({
      integrationId,
      externalId: chatId,
      sessionId,
      displayName,
    })

    return sessionId
  }

  /** Record a provider-accepted message without starting an assistant turn. */
  async recordOutboundMessage(sentBy: AgentIntegrationRecord, externalId: string, receipt: OutboundReceipt): Promise<void> {
    const key = this.getChatSessionKey(sentBy.id, externalId)
    const work = this.enqueueChatWork(sentBy.id, externalId, async () => {
      await runWithOptionalUser(sentBy.createdByUserId, () => this.recordOutboundReceipt(sentBy, externalId, receipt))
    })
    this.pendingReceipts.set(key, work)
    try {
      await work
    } finally {
      if (this.pendingReceipts.get(key) === work) this.pendingReceipts.delete(key)
    }
  }

  /** Recheck access to the installation that actually sent the provider message. */
  private async receiptInstallation(sentBy: AgentIntegrationRecord, externalId: string, replyTarget: OutboundReceipt['replyTarget']): Promise<AgentIntegrationRecord | null> {
    const current = await getIntegration(sentBy.id)
    if (!current || current.status === 'paused' || current.status === 'disconnected') return null
    if (current.provider !== sentBy.provider || current.agentSlug !== sentBy.agentSlug || current.createdByUserId !== sentBy.createdByUserId) return null
    if (current.config !== sentBy.config) {
      const configuration = this.registry.getProvider(sentBy.provider).configuration
      if (!configuration) return null
      try {
        const identity = configuration.uniqueKey(JSON.parse(sentBy.config))
        if (!identity || identity !== configuration.uniqueKey(JSON.parse(current.config))) return null
      } catch (error) {
        reportError(error, 'outbound-config-identity', { integrationId: sentBy.id }, 'warning')
        return null
      }
    }
    const allowed = await this.registry.isAllowed({ integration: current, externalId, replyTarget })
    return allowed && this.isRunning && !this.pausedIds.has(sentBy.id) ? current : null
  }

  private async recordOutboundReceipt(sentBy: AgentIntegrationRecord, externalId: string, receipt: OutboundReceipt): Promise<void> {
    const integration = await this.receiptInstallation(sentBy, externalId, receipt.replyTarget)
    if (!integration) return
    const integrationId = integration.id
    const context = { integration, externalId, replyTarget: receipt.replyTarget }
    const displayName = receipt.title ?? await getLastDisplayName(integrationId, externalId)
    const route = { externalId, displayName, replyTarget: receipt.replyTarget }
    const policy = this.registry.sessionPolicy(integration, route)
    const existing = await resolveActiveSession(integrationId, externalId, policy.timeoutHours, (archivedId) => {
      background(this.teardownManagedSession(integrationId, externalId), { name: 'integration-manager.teardown-session' })
      this.lastSessionTouch.delete(archivedId)
    })
    const actor = await agents.require(integration.agentSlug)
    const uuid = crypto.randomUUID()
    const content = buildOutboundChatNotice(receipt.message, receipt.context)
    const messageOrigin: MessageOrigin = { sender: { type: 'agent', id: integration.agentSlug } }
    const recordCard = async (sessionId: string) => {
      try {
        const display = await sentMessageDisplay(integration, {
          externalId, senderName: actor.name, title: displayName, presentation: receipt.presentation,
        })
        await recordIntegrationMessage({ id: uuid, agentSlug: integration.agentSlug, sessionId, display })
      } catch (error) {
        reportError(error, 'outbound-display', { integrationId, externalId }, 'warning')
      }
    }

    if (existing) {
      if (!await this.receiptInstallation(sentBy, externalId, receipt.replyTarget) || this.clearedSessionRows.has(existing.id)) return
      await recordCard(existing.sessionId)
      try {
        await actor.messages.deliver({ sessionId: existing.sessionId, uuid, content, options: { shouldQuery: false }, context: messageOrigin })
      } catch (error) {
        if (deliveryFailure(error)?.accepted !== false) throw error
        await actor.messages.appendAssistant(existing.sessionId, content, uuid)
        await actor.sessions.recordActivity(existing.sessionId)
      }
      await touchIntegrationSession(existing.id)
      await actor.messages.broadcastEvent(existing.sessionId, { type: 'messages_updated' })
      return
    }

    const connector = this.connections.get(integrationId)?.connector
    const started = connector && await actor.container.start().then(() => true, (error: unknown) => {
      reportError(error, 'outbound-start', { integrationId, externalId }, 'warning')
      return false
    })
    const created = started && connector
      ? await actor.sessions.create({
        ...await integrationSessionOptions(integration, connector.outboundSessionPrompt(context)),
        initialMessage: content,
        initialMessageUuid: uuid,
        initialShouldQuery: false,
        messageContext: { ...messageOrigin, session_trigger: 'integration' },
      }).catch((error: unknown) => {
        // Older containers can refuse creation, and newer ones can confirm
        // they discarded an incomplete transcript. An uncertain receipt
        // stays with the SDK so we never record it twice.
        if (deliveryFailure(error)?.accepted !== false) throw error
        return undefined
      })
      : undefined

    const sessionId = created?.id ?? crypto.randomUUID()
    let discardUnmappedSession = !!created
    try {
      if (!await this.receiptInstallation(sentBy, externalId, receipt.replyTarget)) return
      if (!created) {
        discardUnmappedSession = true
        await actor.messages.appendAssistant(sessionId, content, uuid)
      }
      // A remote DB can commit the insert and lose the acknowledgement. Once
      // publication starts, only discard if we can confirm the row is absent.
      discardUnmappedSession = false
      try {
        await createIntegrationSession({ integrationId, externalId, sessionId, displayName })
      } catch (error) {
        discardUnmappedSession = !await getIntegrationSessionBySessionId(integration.agentSlug, sessionId)
        if (discardUnmappedSession) throw error
      }
    } finally {
      if (discardUnmappedSession) {
        const { deleteSessionAndRecords } = await import('@shared/lib/services/session-deletion')
        await deleteSessionAndRecords(integration.agentSlug, sessionId)
      }
    }

    // Replies can now reach this transcript even if indexing or notification fails.
    await recordCard(sessionId)
    await actor.sessions.register(sessionId, policy.name, {
      ...policy.metadata,
      isAgentIntegrationSession: true,
      agentIntegrationId: integration.id,
      ...(integration.createdByUserId ? { createdByUserId: integration.createdByUserId } : {}),
    })
    await actor.sessions.recordActivity(sessionId)
    await actor.messages.broadcastEvent(sessionId, { type: 'messages_updated' })
  }

  async pauseIntegration(id: string): Promise<void> {
    const generation = this.bumpGeneration(id)
    this.pausedIds.add(id)
    await this.deliveries.cancel(id)
    await this.writeStatus(id, generation, 'paused')
    if (this.generationOf(id) !== generation) return
    await this.teardownConnection(id)
    const record = await getIntegration(id)
    if (record) await this.syncMcpEnvironment(record)
  }

  async resumeIntegration(id: string): Promise<void> {
    // Same claim-before-read as addIntegration: the row read and the status
    // write are both windows in which a pause can land.
    const generation = this.bumpGeneration(id)
    this.pausedIds.delete(id)
    const integration = await getIntegration(id)
    if (!integration) throw new Error(`Chat integration ${id} not found`)
    if (this.generationOf(id) !== generation) return
    // A token invalidation or replacement after the read must win this activation.
    if (await this.writeStatus(id, generation, 'active', null, integration.config) === false) return
    if (this.generationOf(id) !== generation) return
    try {
      await this.connectIntegration({ ...integration, status: 'active' }, generation)
    } catch (err) {
      // The row was just written active: say why it isn't, until a retry reconnects or pauses it.
      // The caller reports this failure; the person who resumed it sees the reason.
      this.consecutiveFailures.set(id, 1)
      try { await this.writeStatus(id, generation, 'error', err instanceof Error ? err.message : String(err)) } catch { /* best-effort */ }
      this.scheduleRetry(id, generation, 1)
      throw err
    }
  }

  getConnector(integrationId: string): AgentIntegration | undefined {
    return this.connections.get(integrationId)?.connector
  }

  /**
   * Introduce the agent as a saveable phone contact, once, at integration creation.
   *
   * Never called on connect: `connectIntegration` also fires on every boot, every
   * reconnect backoff, and every reconcile cycle, so a connect hook would re-send
   * forever and would need a once-only flag that the creation hook does not.
   *
   * Fire-and-forget by design — a missing contact card is cosmetic, a failed setup
   * is not, so this never throws.
   */
  async integrationCreated(integrationId: string): Promise<void> {
    try {
      const integration = await getIntegration(integrationId)
      if (integration) await this.getConnector(integrationId)?.onCreated(integration)
    } catch (err) {
      reportError(err, 'integration-created', { integrationId })
    }
  }

  isIntegrationConnected(integrationId: string): boolean {
    const conn = this.connections.get(integrationId)
    return conn?.connector.isConnected() ?? false
  }

  /** The path the live connection runs on, if it has one and reports it. */
  integrationTransport(integrationId: string): IntegrationTransport | null {
    return this.connections.get(integrationId)?.connector.activeTransport() ?? null
  }

  getActiveIntegrationIds(): string[] {
    return [...this.connections.keys()]
  }

  // ── Connection setup ────────────────────────────────────────────────

  /**
   * Build, register, and connect a connector for `integration`.
   *
   * Returns true when the connection is live AND this call still owns the
   * integration; false when the connect was CANCELLED — a newer lifecycle
   * operation (pause/remove/config update/newer connect) took ownership while
   * we were mid-flight, and its socket (if one opened) has been torn down.
   * Callers must treat false as "stand down", not as success.
   *
   * `expectedGeneration` is passed by callers that claimed the integration
   * before their own reads (add, resume, rebuild); a call that omits it takes
   * ownership here via a bump.
   *
   * A copy of the row read at or before an authorization loss already heard
   * holds the lost authorization, so it is not connected at all. From here
   * until its connector lands, the copy's version is in `connecting`, where a
   * loss heard meanwhile finds it.
   */
  private async connectIntegration(integration: AgentIntegrationRecord, expectedGeneration?: number): Promise<boolean> {
    if (integration.version <= (this.lostVersions.get(integration.id) ?? -1)) return false
    const pending = { version: integration.version }
    this.connecting.set(integration.id, pending)
    try { return await this.connectCopy(integration, pending, expectedGeneration) }
    finally { if (this.connecting.get(integration.id) === pending) this.connecting.delete(integration.id) }
  }

  private async connectCopy(integration: AgentIntegrationRecord, pending: { version: number }, expectedGeneration?: number): Promise<boolean> {
    const id = integration.id
    const generation = expectedGeneration ?? this.bumpGeneration(id)
    if (this.generationOf(id) !== generation || this.pausedIds.has(id)) return false
    this.authorization?.watch(id)

    if (this.connections.has(id)) {
      await this.teardownConnection(id)
      // A newer lifecycle operation landed while we waited on the teardown.
      if (this.generationOf(id) !== generation) return false
    }

    const connector = await this.createConnector(integration)
    // Another window: creating the connector can await.
    if (this.generationOf(id) !== generation) return false

    // The relay is offered once per connection; a provider that can use it does.
    connector.bindHost({
      session: async externalId => this.connections.get(id)?.connector === connector
        ? this.recoverSessionContext(id, externalId, generation) : undefined,
      ensureSession: async externalId => {
        if (this.connections.get(id)?.connector !== connector || this.generationOf(id) !== generation) throw new DeliveryCancelled()
        return this.ensureSession(id, externalId)
      },
      relay: this.relayHost(id),
    })

    const conn: IntegrationConnection = {
      connector,
      integration,
      eventUnsubscribe: null,
      errorUnsubscribe: null,
    }

    conn.eventUnsubscribe = connector.onEvent(async (event): Promise<IntegrationInputResult | void> => {
      try {
        // A replaced connection's events belong to its successor.
        if (this.connections.get(id) !== conn || this.generationOf(id) !== generation) return event.type === 'input' ? 'retry' : undefined
        if (event.type === 'input') {
          const route = connector.resolveRoute(event)
          if (!route.externalId) return 'rejected'
          const result = await this.deliveries.accept(id, event, route)
          if (result === 'accepted' && this.connections.get(id) === conn && this.generationOf(id) === generation) {
            background(connector.acknowledgeInput(event).catch(error => reportError(error, 'acknowledge-input', { integrationId: id })), { name: 'integration-manager.acknowledge-input' })
          }
          return result
        }
        else if (event.type === 'cancel') {
          if (!(await this.isAllowed(integration.id, event.externalId))) return
          await this.deliveries.cancel(integration.id, event.externalId)
          const session = await getIntegrationSession(integration.id, event.externalId)
          if (session && (await (await agents.require(integration.agentSlug)).messages.stop(session.sessionId, { scope: 'turn' })).interrupted) event.onInterrupted?.()
        }
        else if (event.type === 'response') await this.handleInteractiveResponse(integration.id, event)
        else if ((await this.isAllowed(integration.id, event.externalId))) this.preWarmContainer(integration.agentSlug)
      } catch (error) {
        // Processing failures concern this event, not the health of the transport.
        console.error(`[AgentIntegrationManager] Failed to handle ${event.type} event for ${integration.id}:`, error)
        reportError(error, 'event-handler', { integrationId: integration.id, provider: integration.provider, eventType: event.type, externalId: event.externalId })
        if (event.type === 'input') throw error
      }
    })

    const errorUnsubscribe = connector.onError((error) => background(async () => {
      console.error(`[AgentIntegrationManager] Connector error for ${integration.id}:`, error)
      reportError(error, 'connector-error', { integrationId: integration.id, provider: integration.provider, agentSlug: integration.agentSlug })
      try { await this.writeStatus(integration.id, generation, 'error', error.message) } catch { /* best-effort */ }
      this.emitNotification(integration, 'error', error.message)
    }, { name: 'integration-manager.connector-error' }))
    const recoveredUnsubscribe = connector.onRecovered(() => {
      background(this.writeStatus(integration.id, generation, 'active', null).catch(() => { /* best-effort */ }), { name: 'integration-manager.mark-recovered' })
    })
    conn.errorUnsubscribe = () => { errorUnsubscribe(); recoveredUnsubscribe() }

    this.connections.set(integration.id, conn)
    if (this.connecting.get(id) === pending) this.connecting.delete(id)

    try {
      await connector.connect()
    } catch (err) {
      // Tear down only what we still own: a newer connect may have replaced
      // our map entry while this one was failing, and removing THAT would
      // silently kill the healthy winner.
      if (this.connections.get(id) === conn) {
        this.connections.delete(id)
        background(this.disconnectConnection(conn), { name: 'integration-manager.disconnect' })
      } else {
        background(connector.disconnect().catch(() => {}), { name: 'integration-manager.disconnect' })
      }
      throw err
    }
    // A pause/remove/newer-connect that raced the connect owns the teardown
    // now (generation moved, or the map entry is no longer ours) — and a
    // stopped manager must not be resurrected past its stop(). Don't wire up
    // subscriptions for a connection the user just removed; tear down the
    // freshly opened, now-ownerless socket.
    if (this.connections.get(id) !== conn || this.generationOf(id) !== generation || !this.isRunning) {
      if (this.connections.get(id) === conn) this.connections.delete(id)
      background(this.disconnectConnection(conn), { name: 'integration-manager.disconnect' })
      return false
    }
    this.deliveries.wake()
    this.disconnectedSince.delete(integration.id)
    breadcrumb('Integration connected', { integrationId: integration.id, provider: integration.provider })
    this.emitNotification(integration, 'connected')
    // The agent may have handed exactly this setup to the user, and be waiting on it.
    background(answerSetupRequests(integration), { name: 'integration-manager.answer-setup-requests' })

    // Follow again the chats whose session is running now: a turn that began
    // while no connection was there to hear it (a creation accepted during
    // teardown, a turn started from another surface). An idle chat is not
    // loaded; its next turn announces itself (see sessionStarted). Recovery
    // follows only a row that is still the chat's active one, so archived,
    // cleared and timed-out sessions stay unheard (SUP-233).
    const running = await (await agents.require(integration.agentSlug)).live()
    for (const sessionId of new Set([...running.activeSessionIds, ...running.awaitingSessionIds])) {
      const row = await getIntegrationSessionBySessionId(integration.agentSlug, sessionId)
      if (row?.integrationId !== id || row.archivedAt) continue
      if (this.generationOf(id) !== generation) return false
      background(this.recoverSessionContext(id, row.externalId, generation, sessionId)
        .catch(error => reportError(error, 'restore-stream', { integrationId: id, sessionId })), { name: 'integration-manager.restore-stream' })
    }
    // Recovery is bounded to work the family declares unfinished, and runs off
    // the boot/connect critical path so one slow container cannot block others.
    background(connector.sessionsToRecover().then(async sessions => {
      for (const session of sessions) {
        if (this.connections.get(id) !== conn || this.generationOf(id) !== generation) return
        await this.recoverSessionContext(id, session.externalId, generation, session.sessionId)
      }
    }).catch(error => reportError(error, 'restore-sessions', { integrationId: id })), { name: 'integration-manager.restore-sessions' })
    await this.syncMcpEnvironment(integration)
    return this.generationOf(id) === generation
  }

  private async syncMcpEnvironment(integration: AgentIntegrationRecord): Promise<void> {
    if (!this.registry.getDefinition(integration.provider)?.capabilities.includes('mcp')) return
    try { await syncRemoteMcpAgents([integration.agentSlug]) }
    catch (error) { reportError(error, 'sync-mcp', { integrationId: integration.id }) }
  }

  private async createConnector(integration: AgentIntegrationRecord): Promise<AgentIntegration> {
    return this.registry.create(integration)
  }

  private disconnectConnection(conn: IntegrationConnection): Promise<void> {
    conn.eventUnsubscribe?.()
    conn.errorUnsubscribe?.()
    return conn.connector.disconnect().catch((err) => {
      console.error(`[AgentIntegrationManager] Error disconnecting:`, err)
      reportError(err, 'disconnect', { integrationId: conn.integration.id, provider: conn.integration.provider })
    })
  }

  // ── Chat session management ────────────────────────────────────────

  private getChatSessionKey(integrationId: string, chatId: string): string {
    return `${integrationId}:${chatId}`
  }

  private async sessionAgent(session: ManagedSession): Promise<AgentReference> {
    return session.agent ??= await agents.require(session.integration.agentSlug)
  }

  private getOrCreateChatSession(integrationId: string, chatId: string): ManagedSession | null {
    const key = this.getChatSessionKey(integrationId, chatId)
    const existing = this.chatSessions.get(key)
    if (existing) return existing

    const conn = this.connections.get(integrationId)
    if (!conn) return null

    const session: ManagedSession = {
      connector: conn.connector, integration: conn.integration, chatId,
      context: { integration: conn.integration, externalId: chatId }, sseUnsubscribe: null,
    }
    this.chatSessions.set(key, session)
    return session
  }

  /** Point the chat session at `sessionId` and listen to it; resolves once listening, so nothing it does after is missed. */
  private async subscribeChatSession(integrationId: string, chatId: string, sessionId: string): Promise<void> {
    const session = this.getOrCreateChatSession(integrationId, chatId)
    if (!session) return
    session.sseUnsubscribe?.()
    if (session.sessionId && session.sessionId !== sessionId) {
      session.connector.releaseSession(session.context)
      this.cancelRecoveryWake(session)
      session.recovery = undefined
      session.recovered = false
      session.recoveryReported = false
    }
    session.sessionId = sessionId
    session.context = routing(session.context, { sessionId })
    // Set before the await: a later subscribe or a teardown meanwhile ends this one.
    let reader: ReadableStreamDefaultReader<SessionEvent> | undefined
    let ended = false
    const unsubscribe = () => {
      ended = true
      if (reader) background(reader.cancel(), { name: 'integration-manager.cancel-session-events' })
    }
    session.sseUnsubscribe = unsubscribe
    const events = await (await this.sessionAgent(session)).messages.subscribe(sessionId)
    if (ended) {
      await events.cancel()
      return
    }
    reader = events.getReader()
    background(this.readSessionEvents(reader, integrationId, chatId, sessionId, session)
      .catch(error => reportError(error, 'sse-event', { integrationId, chatId })), { name: 'integration-manager.read-session-events' })
    await this.observe(session)
  }

  /** The chat session's side of its agent session's event stream, until the stream is cancelled. */
  private async readSessionEvents(reader: ReadableStreamDefaultReader<SessionEvent>, integrationId: string, chatId: string, sessionId: string, session: ManagedSession): Promise<void> {
    for (let next = await reader.read(); !next.done; next = await reader.read()) {
      const event = next.value
      // Provisional activity is visible to the app, but is not a real turn
      // start/completion for the integration's durable work queue.
      if (event.provisional) continue
      this.enqueueSSEEvent(integrationId, chatId, event, sessionId, session)
    }
  }

  /** Let the connector see what the chat's session is doing now. */
  private async observe(session: ManagedSession): Promise<void> {
    if (!session.connector.observesActivity) {
      session.connector.observeSession({ ...session.context, activity: 'unknown' })
      return
    }
    const observed = await this.currentObservation(session)
    if (observed) session.connector.observeSession(observed)
  }

  /**
   * `observation`, or nothing when the chat was cleared or re-pointed while
   * its session's activity was read: observing then would revive a session
   * the connector has already released, or stamp the old session's state
   * onto the new one.
   */
  private async currentObservation(session: ManagedSession): Promise<IntegrationSessionContext | undefined> {
    const { sessionId } = session
    const observed = await this.observation(session)
    return this.isCurrentSession(session.integration.id, session.chatId, session, sessionId) ? observed : undefined
  }

  /** The chat session's context, with its session's activity read as of now. */
  private async observation(session: ManagedSession): Promise<IntegrationSessionContext> {
    const { context } = session
    if (!context.sessionId || session.sessionId !== context.sessionId) return { ...context, activity: 'unknown' }
    const { activity } = await (await this.sessionAgent(session)).sessions.live(context.sessionId)
    // Busy is already proven by the host; default idle is not proof after restart.
    return { ...context, activity: session.recovered || activity !== 'idle' ? activity : 'unknown' }
  }

  /** One owner for runtime recovery, including pause/clear races and retry. */
  private async recoverSessionContext(integrationId: string, externalId: string, generation: number, expectedSessionId?: string): Promise<IntegrationSessionContext | undefined> {
    const conn = this.connections.get(integrationId)
    if (!conn || !this.isRunning || this.generationOf(integrationId) !== generation) return
    const clears = this.sessionClears
    const cached = this.chatSessions.get(this.getChatSessionKey(integrationId, externalId))
    const actor = await agents.require(conn.integration.agentSlug)
    // This is an observation, not an authorization grant. Input/output paths
    // still check current access. Clears and lifecycle changes invalidate this
    // cache, and a busy session with a lost stream must re-enter recovery.
    if (cached?.recovered && cached.recoveryClears === clears && cached.sessionId &&
      (!expectedSessionId || cached.sessionId === expectedSessionId)) {
      const live = await actor.sessions.live(cached.sessionId)
      if (live.activity === 'idle' || live.streamAttached) return this.currentObservation(cached)
    }
    const row = await getIntegrationSession(integrationId, externalId)
    if (!row || (expectedSessionId && row.sessionId !== expectedSessionId) || this.clearedSessionRows.has(row.id) || clears !== this.sessionClears) return
    if (!(await this.isAllowed(integrationId, externalId)) || this.connections.get(integrationId) !== conn || this.generationOf(integrationId) !== generation || clears !== this.sessionClears) return
    let managed = this.chatSessions.get(this.getChatSessionKey(integrationId, externalId))
    if (!managed || managed.sessionId !== row.sessionId) {
      await this.subscribeChatSession(integrationId, externalId, row.sessionId)
      managed = this.chatSessions.get(this.getChatSessionKey(integrationId, externalId))
    }
    if (!managed) return
    const session = managed
    const current = () => this.isRunning && this.connections.get(integrationId) === conn && this.generationOf(integrationId) === generation && this.isCurrentSession(integrationId, externalId, session, row.sessionId)
    const before = await actor.sessions.live(row.sessionId)
    const lostActiveStream = !before.streamAttached && before.activity !== 'idle'
    // Nothing awaits between the check and the claim: one recovery at a time.
    if ((!session.recovered || lostActiveStream) && !session.recovery) {
      session.recovery = (async () => {
        const live = await actor.sessions.live(row.sessionId)
        if (!live.streamAttached || live.activity === 'idle') {
          if (!live.streamAttached) await actor.container.start()
          if (!current() || !(await this.isAllowed(integrationId, externalId)) || !current()) return
          // Cold hosts otherwise discard terminal replay as already settled, so
          // the attach marks an idle session active around it, and undoes the
          // mark after (a cold resume may have no turn to replay; a failed
          // attach must leave unknown activity free to retry). Only an explicit
          // recovery demand reaches here; idle historical mappings are never
          // marked active or attached on their own. Host delivery is already
          // listening; the handshake can replay idle/error.
          await actor.sessions.attach(row.sessionId, { replayTerminal: true })
        }
        if (!current()) return
        session.recovered = true
        session.recoveryReported = false
        this.cancelRecoveryWake(session)
        await this.observe(session)
      })().catch(async error => {
        if (!current()) return
        if (this.isSessionGoneError(error)) {
          session.recovered = true
          // Clear the provisional activity without delivering a false successful
          // completion for the missing session. The next input owns reattachment.
          session.sseUnsubscribe?.()
          session.sseUnsubscribe = null
          await actor.sessions.markIdle(row.sessionId)
          this.enqueueSSEEvent(integrationId, externalId, { type: 'session_error', error: 'The runtime session is no longer available.' }, row.sessionId)
          return
        }
        if (!session.recoveryReported) reportError(error, 'restore-stream', { integrationId, sessionId: row.sessionId })
        session.recoveryReported = true
        session.recoveryWake = `${this.restoreStreamTask.type}:${this.getChatSessionKey(integrationId, externalId)}`
        background(taskManager().at(Date.now() + 30_000, session.recoveryWake, {
          taskType: this.restoreStreamTask.type,
          payload: { integrationId, externalId, generation, sessionId: row.sessionId, actingUserId: getRequestUserId() },
        }), { name: 'integration-manager.schedule-restore-stream' })
      }).finally(() => { if (session.sessionId === row.sessionId) session.recovery = undefined })
    }
    await session.recovery
    if (!current()) return
    if (session.recovered) session.recoveryClears = clears
    return this.currentObservation(session)
  }

  // `observe` is the chat session to mark live before the event is handled.
  // The access check behind both is a database read, so it runs on the queue:
  // events keep the order they arrived in, and a failed check lands in the
  // error boundary below instead of escaping as an unhandled rejection. It is
  // made at most once per event (see streamAccess for text deltas), and what
  // it read is what the event is delivered with.
  private enqueueSSEEvent(integrationId: string, chatId: string, event: unknown, sessionId: string, observe?: ManagedSession): void {
    const queueKey = `sse:${integrationId}:${chatId}`
    const current = this.messageQueues.get(queueKey) ?? Promise.resolve()
    const next = current.then(async () => {
      try {
        // No live session, or output queued before a rotation: there is nothing
        // to observe or deliver, so nothing to read either.
        const live = this.chatSessions.get(this.getChatSessionKey(integrationId, chatId))
        const integration = live && live.sessionId === sessionId ? await this.streamAccess(live, sessionId, event) : undefined
        if (observe && integration && this.isCurrentSession(integrationId, chatId, observe, sessionId)) {
          await this.observe(observe)
        }
        await this.handleSSEEvent(integrationId, chatId, event, sessionId, integration)
      } catch (err) {
        console.error(`[AgentIntegrationManager] Error handling SSE event:`, err)
        reportError(err, 'sse-event', { integrationId, chatId, eventType: (event as any)?.type })
      }
    })
    this.messageQueues.set(queueKey, next)
    this.scheduleQueueEviction(queueKey, next)
  }

  /**
   * Whether `session` is still the live chat session for this chat, bound to
   * `sessionId`. A queued observation waits behind earlier events; if the
   * chat was cleared or re-pointed meanwhile, observing would revive a
   * session the connector has already released.
   */
  private isCurrentSession(integrationId: string, chatId: string, session: ManagedSession, sessionId: string | undefined): boolean {
    const live = this.chatSessions.get(this.getChatSessionKey(integrationId, chatId))
    return live === session && live.sessionId === sessionId
  }

  // ── Health monitoring ───────────────────────────────────────────────

  private async runHealthChecks(): Promise<void> {
    await this.finishWaitingSetups()
    for (const session of [...this.chatSessions.values()]) {
      const starts = this.sessionStarts
      if (await this.isSettled(session)) {
        // A turn that started while the session was read is this chat's to hear.
        if (this.sessionStarts === starts) this.releaseChat(session)
        continue
      }
      if (!(await this.isAllowed(session.integration.id, session.chatId))) continue
      // The access check is a window in which the chat can be cleared.
      if (!this.isCurrentSession(session.integration.id, session.chatId, session, session.sessionId)) continue
      await this.observe(session)
      if (session.sessionId) {
        const live = await (await this.sessionAgent(session)).sessions.live(session.sessionId)
        if (live.activity !== 'idle' && !live.streamAttached) {
          background(this.recoverSessionContext(session.integration.id, session.chatId, this.generationOf(session.integration.id), session.sessionId)
            .catch(error => reportError(error, 'restore-stream', { integrationId: session.integration.id })), { name: 'integration-manager.restore-stream' })
        }
      }
    }

    await this.reconcileIntegrations({ force: false })
  }

  /** A setup waiting on someone outside Gamut connects once its provider confirms they acted. */
  private async finishWaitingSetups(): Promise<void> {
    for (const row of await listIntegrations()) {
      if (!this.isRunning) return
      const setup = this.registry.getDefinition(row.provider) ? this.registry.getProvider(row.provider).setup : undefined
      if (!setup?.finish || row.status === 'paused' || this.finishingIds.has(row.id)) continue
      // checkSetup reports the failure.
      background(this.checkSetup(row, setup.finish).catch(() => {}), { name: 'integration-manager.finish-setup' })
    }
  }

  /** Asks the provider now whether one waiting setup can finish, joining a check already running for it. */
  async finishWaitingSetup(id: string): Promise<void> {
    const row = await getIntegration(id)
    const setup = row && this.registry.getDefinition(row.provider) ? this.registry.getProvider(row.provider).setup : undefined
    if (!row || !setup?.finish || row.status === 'paused') return
    await this.checkSetup(row, setup.finish)
  }

  /** A reauthorization now waits on someone outside Gamut: the pause it took is lifted so the setup can finish. */
  async awaitSetup(id: string): Promise<void> {
    const generation = this.bumpGeneration(id)
    this.pausedIds.delete(id)
    await this.writeStatus(id, generation, 'disconnected')
  }

  private checkSetup(record: AgentIntegrationRecord, finish: NonNullable<IntegrationProviderSetup['finish']>): Promise<void> {
    const running = this.finishingIds.get(record.id)
    if (running) return running
    // An outage is reported once, whichever check meets it first: the pass, the open setup's timer or a click.
    const check = this.finishSetup(record, finish)
      .then(() => { this.failedFinishIds.delete(record.id) }, error => {
        if (!this.failedFinishIds.has(record.id)) reportError(error, 'finish-setup', { integrationId: record.id, provider: record.provider })
        this.failedFinishIds.add(record.id)
        throw error
      })
      .finally(() => this.finishingIds.delete(record.id))
    this.finishingIds.set(record.id, check)
    return check
  }

  private async finishSetup(record: AgentIntegrationRecord, finish: NonNullable<IntegrationProviderSetup['finish']>): Promise<void> {
    // A pause, delete or edit during the check owns the integration from then on.
    const generation = this.generationOf(record.id)
    if (await finish(record) !== 'finished') return
    const row = await getIntegration(record.id)
    // A stop clears generations: the resume then leaves the row active for the next start.
    if (!row || row.status === 'paused' || this.pausedIds.has(row.id) || (this.isRunning && this.generationOf(row.id) !== generation)) return
    clearCompletedChannel(toPublicAgentIntegration(row))
    await this.resumeIntegration(row.id)
  }

  /**
   * A session started a turn, from any surface (a chat message, the app, a
   * scheduled wake, another agent). A chat is held only while its session
   * runs, so one that is not held is found by the session and followed from
   * here; what the session does next reaches it.
   */
  async sessionStarted(agentSlug: string, sessionId: string): Promise<void> {
    this.sessionStarts += 1
    if (!this.isRunning) return
    for (const held of this.chatSessions.values()) {
      if (held.sessionId === sessionId && held.integration.agentSlug === agentSlug) return
    }
    if (![...this.connections.values()].some(conn => conn.integration.agentSlug === agentSlug)) return
    const row = await getIntegrationSessionBySessionId(agentSlug, sessionId)
    if (!row || row.archivedAt) return
    await this.recoverSessionContext(row.integrationId, row.externalId, this.generationOf(row.integrationId), sessionId)
  }

  /** The chat's session runs nothing and waits on nothing, and no message or event of the chat is being handled. */
  private async isSettled(session: ManagedSession): Promise<boolean> {
    const key = this.getChatSessionKey(session.integration.id, session.chatId)
    const handling = () => this.messageQueues.has(key) || this.messageQueues.has(`sse:${key}`) || !!session.recovery || !!session.recoveryWake
    if (handling()) return false
    if (!session.sessionId) return true
    const live = await (await this.sessionAgent(session)).sessions.live(session.sessionId)
    return live.activity === 'idle' && !live.isAwaitingInput && live.openRequests.length === 0 && !handling()
  }

  /**
   * Stop holding a chat whose session settled. Its row stays active: the
   * chat's next message resolves it, and a turn started elsewhere finds it by
   * the session. Thread chats stay open until they rotate, so a busy workspace
   * has thousands of rows, and holding each one made connect and every health
   * pass cost as much as all of them.
   */
  private releaseChat(session: ManagedSession): void {
    if (!this.isCurrentSession(session.integration.id, session.chatId, session, session.sessionId)) return
    this.stopSession(session)
    this.chatSessions.delete(this.getChatSessionKey(session.integration.id, session.chatId))
  }

  /**
   * Reconcile live connections against the DB work list.
   *
   * The DB (every startup-eligible integration: status active/error) is the
   * source of truth, NOT the in-memory connections map — an integration whose
   * reconnect failed has no map entry, and iterating the map is exactly what
   * used to orphan it forever. Here a missing entry just means "rebuild now".
   * A failed rebuild retries on its own backoff timer, which this pass leaves alone.
   *
   * force=false (health tick): rebuild orphans immediately; give a present-but-
   * disconnected connector a grace window first, so its own faster reconnect
   * loop (iMessage backoff, Slack socket restart) wins when the outage is short.
   * force=true (system resume): rebuild everything — sockets are suspect after
   * sleep and honest isConnected() may lag a half-open TCP connection by up to
   * a ping cycle.
   *
   * Rebuilds run serially: connects fail fast (connector-level timeouts), and
   * one integration hammering a dead network shouldn't be parallelized anyway.
   */
  private async reconcileIntegrations(opts: { force: boolean, jumpRetries?: boolean }): Promise<void> {
    const now = Date.now()
    for (const integration of await listStartupIntegrations()) {
      // A stop() mid-pass (app shutdown) must not resurrect connections it
      // just tore down.
      if (!this.isRunning) return
      const id = integration.id
      const generation = this.generationOf(id)
      if (this.reconcilingIds.has(id) || this.pausedIds.has(id)) continue
      // A failed integration retries on its own backoff timer; a system resume and its follow-ups jump it.
      if (!opts.force && !opts.jumpRetries && this.retryTimers.has(id)) continue

      const conn = this.connections.get(id)
      const connected = conn?.connector.isConnected() ?? false

      if (connected && !opts.force) {
        this.disconnectedSince.delete(id)
        this.consecutiveFailures.delete(id)
        if (integration.status === 'error') {
          // The connector recovered on its own — clear the stale error badge.
          try { await this.writeStatus(id, generation, 'active', null) } catch { /* best-effort */ }
        }
        continue
      }

      if (conn && !connected && !opts.force) {
        if (!this.disconnectedSince.has(id)) this.disconnectedSince.set(id, now)
        if (now - this.disconnectedSince.get(id)! < HEALTH_CHECK_ERROR_THRESHOLD_MS) continue
      }

      await this.rebuildIntegration(id, opts.force ? 'resume-reconnect' : 'health-check-reconnect')
    }
  }

  private scheduleRetry(id: string, generation: number, failures: number): void {
    if (!this.isRunning || this.generationOf(id) !== generation) return
    this.cancelRetry(id)
    this.retryTimers.set(id, setTimeout(() => {
      this.retryTimers.delete(id)
      if (!this.isRunning || this.reconcilingIds.has(id) || this.pausedIds.has(id)) return
      background(this.rebuildIntegration(id, 'health-check-reconnect'), { name: 'integration-manager.retry-reconnect' })
    }, integrationRetryDelayMs(failures)))
  }

  private cancelRetry(id: string): void {
    clearTimeout(this.retryTimers.get(id))
    this.retryTimers.delete(id)
  }

  /** Tear down and reconnect one integration, with retry/auto-pause accounting. */
  private async rebuildIntegration(id: string, operation: string): Promise<void> {
    this.reconcilingIds.add(id)
    try {
      // Capture the lifecycle generation before anything else: any user
      // operation from here on (pause, delete, config update) bumps it, and
      // this rebuild must then CANCEL — reconnecting from the row snapshot
      // below would resurrect a paused integration or restore pre-update
      // credentials, and writing status would clobber what the user's
      // operation just wrote.
      const generation = this.generationOf(id)

      // Fresh read: the user may have paused, deleted, or disconnected it since the list snapshot or the retry was set.
      const integration = await getIntegration(id)
      if (!integration || !RETRYABLE_STATUSES.has(integration.status)) return
      // The read is a window in which a user operation can take ownership; a
      // teardown now would kill the connection that operation just made.
      if (!this.isRunning || this.generationOf(id) !== generation) return

      // The teardown wipes the failure counter (correct for user-initiated
      // removal); capture it first so retry accounting survives.
      const prevFailures = this.consecutiveFailures.get(id) ?? 0
      try {
        await this.teardownConnection(id)
        // Re-read after the teardown await — a user operation may have landed
        // in the gap, and the manager may have been stopped.
        if (!this.isRunning || this.generationOf(id) !== generation) return
        const fresh = await getIntegration(id)
        if (!fresh || !RETRYABLE_STATUSES.has(fresh.status)) return
        if (!this.isRunning || this.generationOf(id) !== generation) return

        const connected = await this.connectIntegration(fresh, generation)
        if (!connected) return // ownership lost mid-connect — cancelled, not successful
        this.disconnectedSince.delete(id)
        this.consecutiveFailures.delete(id)
        if (fresh.status === 'error') {
          try { await this.writeStatus(id, generation, 'active', null) } catch { /* best-effort */ }
        }
      } catch (err) {
        // A cancelled rebuild reports nothing: the failure was (or may have
        // been) caused by the user's own operation tearing our connect down,
        // and an 'error' write would flip their fresh 'paused' back to a
        // startup-eligible status.
        if (!this.isRunning || this.generationOf(id) !== generation) return
        const failures = prevFailures + 1
        this.consecutiveFailures.set(id, failures)
        console.error(`[AgentIntegrationManager] Reconnect failed for ${id} (attempt ${failures}):`, err)

        // Only a failure a person must fix pauses; anything else retries with backoff until it connects.
        if (err instanceof IntegrationNeedsAttentionError) {
          console.error(`[AgentIntegrationManager] ${id}: needs attention — pausing`)
          reportError(err, 'health-check-auto-pause', { integrationId: id, provider: integration.provider, failures }, 'warning')
          try {
            await this.deliveries.cancel(id)
            await this.writeStatus(id, generation, 'paused', err.message)
            if (this.isRunning && this.generationOf(id) === generation) await this.syncMcpEnvironment(integration)
          } catch { /* best-effort */ }
          this.emitNotification(integration, 'error', err.message)
          this.disconnectedSince.delete(id)
          this.consecutiveFailures.delete(id)
          return
        }

        try { await this.writeStatus(id, generation, 'error', `Reconnect failed (attempt ${failures}): ${err}`) } catch { /* best-effort */ }
        this.scheduleRetry(id, generation, failures)
        // Notify and report once per outage, not once per retry.
        if (failures === 1) {
          reportError(err, operation, { integrationId: id, provider: integration.provider })
          this.emitNotification(integration, 'error', 'Connection lost')
        }
      }
    } finally {
      this.reconcilingIds.delete(id)
    }
  }

  /**
   * Once `promise` (the tail enqueued for `queueKey`) settles, drop it from the
   * map so messageQueues stays bounded. The identity check is the crux: a newer
   * enqueue chains off this promise and replaces the map slot, so we evict only
   * if the map still holds *this* promise — otherwise we'd delete a live,
   * still-running successor. In-flight entries are never evicted because their
   * `.finally` hasn't run yet. This makes a periodic sweep unnecessary: native
   * Promise state can't be read synchronously, but driving eviction off the
   * promise's own settlement avoids needing to.
   */
  private scheduleQueueEviction(queueKey: string, promise: Promise<void>): void {
    promise.catch(() => {}).finally(() => {
      if (this.messageQueues.get(queueKey) === promise) {
        this.messageQueues.delete(queueKey)
      }
    })
  }

  // ── Message queue (serial per integration+chat) ─────────────────────

  private enqueueMessage(integrationId: string, message: IntegrationInputEvent, route: IntegrationRoute, attempt: DeliveryAttempt): Promise<void> {
    return this.enqueueChatWork(integrationId, route.externalId, () => this.handleIncomingMessage(integrationId, message, route, attempt))
  }

  private enqueueChatWork(integrationId: string, externalId: string, work: () => Promise<void>): Promise<void> {
    const queueKey = this.getChatSessionKey(integrationId, externalId)
    const current = this.messageQueues.get(queueKey) ?? Promise.resolve()
    const next = current.catch(() => {}).then(work)
    this.messageQueues.set(queueKey, next)
    this.scheduleQueueEviction(queueKey, next)
    return next
  }

  private async handleIncomingMessage(integrationId: string, message: IntegrationInputEvent, route: IntegrationRoute, attempt: DeliveryAttempt): Promise<void> {
    const integration = await getIntegration(integrationId)
    if (!integration) throw new DeliveryCancelled()
    return runWithOptionalUser(integration.createdByUserId ?? undefined, () =>
      this.handleIncomingMessageInner(integrationId, message, integration, route, attempt))
  }

  private async handleIncomingMessageInner(integrationId: string, message: IntegrationInputEvent,
    integration: AgentIntegrationRecord, route: IntegrationRoute, attempt: DeliveryAttempt): Promise<void> {
    const conn = this.connections.get(integrationId)
    if (!conn) throw new DeliveryCancelled()
    const generation = this.generationOf(integrationId)
    let sessionRowId: string | undefined
    const chatId = route.externalId
    const context = { integration, externalId: chatId, interactionId: route.interactionId, replyTarget: route.replyTarget }
    const check = () => {
      attempt.assertCurrent()
      if (this.connections.get(integrationId) !== conn || this.generationOf(integrationId) !== generation || (sessionRowId && this.clearedSessionRows.has(sessionRowId))) throw new DeliveryCancelled()
    }
    if (!await conn.connector.authorize(context, message)) return
    if (!(await this.isAllowed(integrationId, chatId))) return
    check()
    if (conn.connector.handleProviderInput) {
      if (await conn.connector.handleProviderInput(message, context, check)) return
      check()
    }
    const notice = route.notice
    if (notice) await attempt.notifyRoute(() => this.deliver(integrationId, chatId, { type: 'message', text: notice }))
    if (route.action === 'ignore') return
    if (route.action === 'reset') {
      await this.deliveries.cancel(integrationId, chatId, attempt.id)
      await this.clearChatSession(integrationId, chatId)
      return
    }
    const { agentExists } = await import('@shared/lib/services/agent-service')
    if (!(await agentExists(integration.agentSlug))) throw new PermanentDeliveryError('Agent no longer exists')
    if (!(await this.isAllowed(integrationId, chatId))) return
    check()
    const actor = await agents.require(integration.agentSlug)
    await actor.container.start()
    check()
    // The session a new one replaces, so the new one can point to it. An
    // explicit reset leaves no active row and drops the lineage, so it starts clean.
    const chatKey = this.getChatSessionKey(integrationId, chatId)
    const chatSession = await resolveActiveSession(integrationId, chatId, conn.connector.sessionPolicy(integration, route).timeoutHours,
      (archivedId, archivedSessionId) => {
        background(this.teardownManagedSession(integrationId, chatId), { name: 'integration-manager.teardown-session' })
        this.lastSessionTouch.delete(archivedId)
        this.replacedSessions.set(chatKey, archivedSessionId)
      })
    // An unaccepted input may follow a replacement mapping after timeout or
    // self-heal. Explicit user resets cancel its row, not other chats' attempts.
    sessionRowId = chatSession?.id
    let sessionId = chatSession?.sessionId
    let replacesOutboundSession: string | undefined
    await attempt.bind(sessionId ?? null)
    if (sessionId) {
      // A failed attachment is still before handoff and is safe to retry. Only
      // a definitively missing session rotates; uncertain sends never do.
      await this.subscribeChatSession(integrationId, chatId, sessionId)
      try {
        await actor.sessions.attach(sessionId)
      } catch (error) {
        if (!this.isSessionGoneError(error)) throw error
        if (hasOutboundSessionState(chatSession!.providerData)) replacesOutboundSession = chatSession!.id
        await this.teardownManagedSession(integrationId, chatId, replacesOutboundSession ? undefined : { archive: chatSession!.id })
        this.replacedSessions.set(chatKey, sessionId)
        sessionId = undefined
        sessionRowId = replacesOutboundSession
        await attempt.bind(null)
      }
    }
    const input = await conn.connector.prepareInput(message, { ...context, actor, sessionId, deliveryId: attempt.id })
    if (input.skip) return
    // The awaited provider context work may race pause, auth loss or reset.
    // Use the current mapping as well as generation immediately before handoff.
    if (!(await this.isAllowed(integrationId, chatId))) return
    if (this.connections.get(integrationId) !== conn || this.generationOf(integrationId) !== generation) throw new DeliveryCancelled()
    check()
    if (!sessionId) {
      await this.startNewChatSession(integration, actor, route, input, attempt, check, replacesOutboundSession)
      return // createSession sends the first input; never send it a second time.
    } else {
      check()
      // Clarification replies can resume synchronously; route output to this message first.
      const replyingSession = this.chatSessions.get(this.getChatSessionKey(integrationId, chatId))
      if (replyingSession) replyingSession.context = routing(context, { sessionId })
      if (await attempt.consume(sessionId, () => conn.connector.consumeInput(message, { ...context, actor, sessionId }, input), check)) return
      if (route.displayName && route.displayName !== chatSession?.displayName && conn.connector.shouldUpdateDisplayName(chatSession?.displayName)) {
        await updateIntegrationSessionName(chatSession!.id, route.displayName)
      }
    }
    const managed = this.chatSessions.get(this.getChatSessionKey(integrationId, chatId))
    if (managed) managed.context = routing(context, { sessionId })
    await this.deliver(integrationId, chatId, { type: 'turn-started' }, sessionId)
    if (!(await this.isAllowed(integrationId, chatId))) return
    attempt.assertCurrent()
    if (this.connections.get(integrationId) !== conn || this.generationOf(integrationId) !== generation) throw new DeliveryCancelled()
    const send = async (targetSession: string) => {
      const display = await this.recordInput(integration, conn.connector, targetSession, attempt.id, input)
      // Watchers of the session get the card live, as for a message sent
      // from the app, once the handoff's checks have passed.
      return attempt.handoff(targetSession, () => actor.messages.deliver({
        sessionId: targetSession,
        content: input.text,
        uuid: attempt.id,
        ...(display ? { echo: { content: input.text, integration: display } } : {}),
        context: integrationContext(integration, input),
      }), check)
    }
    try { await send(sessionId) }
    catch (error) {
      if (deliveryFailure(error)?.code !== 'session-gone') throw error
      const missing = await getIntegrationSession(integrationId, chatId)
      if (missing?.sessionId !== sessionId) throw new DeliveryCancelled()
      if (hasOutboundSessionState(missing.providerData)) replacesOutboundSession = missing.id
      await this.teardownManagedSession(integrationId, chatId, replacesOutboundSession ? undefined : { archive: missing.id })
      this.replacedSessions.set(chatKey, sessionId)
      sessionRowId = replacesOutboundSession
      await attempt.bind(null)
      if (!(await this.isAllowed(integrationId, chatId))) return
      check()
      await this.startNewChatSession(integration, actor, route, input, attempt, check, replacesOutboundSession)
      return
    }
    if (chatSession) {
      const now = Date.now()
      if (now - (this.lastSessionTouch.get(chatSession.id) ?? 0) > 60_000) {
        try { await touchIntegrationSession(chatSession.id) } catch { /* best-effort */ }
        this.lastSessionTouch.set(chatSession.id, now)
      }
    }
  }

  /**
   * Record the app's card for an input under the uuid it is sent with (the
   * delivery ID, stable across retries), before the handoff, so the transcript
   * entry resolves to it on arrival. A handoff that fails or is uncertain keeps
   * its row: an accepted message must not lose its card, and an unaccepted one
   * never matches a transcript entry. Resolves to the card, null when there is none.
   */
  private async recordInput(integration: AgentIntegrationRecord, connector: AgentIntegration, sessionId: string, uuid: string, input: PreparedIntegrationInput): Promise<IntegrationMessageDisplay | null> {
    if (!input.display) return null
    return recordIntegrationMessage({
      id: uuid, sessionId, agentSlug: integration.agentSlug,
      display: this.registry.messageDisplay(integration, input.display, connector.definition.family),
    })
  }

  /** Creation sends the initial input and is itself a durable runtime handoff. */
  private async startNewChatSession(
    integration: AgentIntegrationRecord,
    actor: AgentOperations,
    route: IntegrationRoute,
    input: PreparedIntegrationInput,
    attempt: DeliveryAttempt,
    check: () => void,
    replacesOutboundSession?: string,
  ): Promise<void> {
    const connector = this.connections.get(integration.id)?.connector
    if (!connector) throw new DeliveryCancelled()
    const chatId = route.externalId
    const chatKey = this.getChatSessionKey(integration.id, chatId)
    const continuesFrom = this.replacedSessions.get(chatKey)
    // Provider-specific session context (DM vs channel vs thread, delivery
    // semantics) — owned by each connector class, not the manager.
    const previous = continuesFrom ? continuationPrompt(continuesFrom) : null
    const systemPrompt = [input.systemPrompt, previous].filter(Boolean).join('\n\n') || undefined
    const options = await integrationSessionOptions(integration, systemPrompt)

    check()
    const containerSession = await attempt.handoff(undefined, () => actor.sessions.create({
      ...options,
      initialMessage: input.text,
      initialMessageUuid: attempt.id,
      messageContext: { ...integrationContext(integration, input), session_trigger: 'integration' },
    }), check)

    // Retain the returned ID before any fallible registration/stream work, so
    // reconciliation can find the initial message's UUID without replaying it.
    const sessionId = containerSession.id
    await attempt.bind(sessionId)
    // Nobody can be watching a session that did not exist: the transcript carries it.
    await this.recordInput(integration, connector, sessionId, attempt.id, input)
    // Runtime acceptance outlives a socket. Finish routing under the delivery's
    // durable ownership rather than the connector/generation captured at send.
    const checkSetup = async () => {
      await attempt.assertOwned()
      if (this.pausedIds.has(integration.id)) throw new DeliveryCancelled()
    }
    await checkSetup()
    breadcrumb('New chat session created', { integrationId: integration.id, sessionId, provider: integration.provider })

    const displayName = route.displayName
    const policy = connector.sessionPolicy(integration, route)
    await actor.sessions.register(sessionId, policy.name)
    await actor.sessions.updateMetadata(sessionId, {
      ...policy.metadata,
      isAgentIntegrationSession: true,
      agentIntegrationId: integration.id,
      ...(integration.createdByUserId ? { createdByUserId: integration.createdByUserId } : {}),
    })

    await checkSetup()
    const mappingId = await createIntegrationSession({
      integrationId: integration.id,
      externalId: chatId,
      sessionId,
      displayName,
      sessionReference: route.sessionReference,
      ...(replacesOutboundSession && { replacesOutboundSession }),
    })
    if (this.replacedSessions.get(chatKey) === continuesFrom) this.replacedSessions.delete(chatKey)

    try { await checkSetup() }
    catch (error) {
      // A reset/cancel may have landed while the INSERT was in flight.
      await archiveIntegrationSession(mappingId)
      throw error
    }

    // Creation already started the turn. If rebuilding has temporarily removed
    // the connector, the mapping and active mark let connect restore its stream.
    await actor.sessions.markActive(sessionId)
    await this.deliver(integration.id, chatId, { type: 'turn-started' }, sessionId)
    await checkSetup()
    const managed = this.getOrCreateChatSession(integration.id, chatId)
    if (!managed) return
    managed.context = { integration, externalId: chatId, sessionId, interactionId: route.interactionId, replyTarget: route.replyTarget }
    await this.subscribeChatSession(integration.id, chatId, sessionId)
    await actor.sessions.attach(sessionId)
    if (this.isCurrentSession(integration.id, chatId, managed, sessionId)) managed.recovered = true
  }

  /**
   * True when a container call failed because the agent session no longer exists
   * there (evicted / not resumable) — as opposed to a transient container or
   * network error. Gates the send-time self-heal so only genuinely-gone sessions
   * are rotated, while transient errors still surface a retry prompt.
   */
  private isSessionGoneError(err: unknown): boolean {
    if (!(err instanceof Error)) return false
    // Matches both shapes the container surfaces: the 404 guard's generic
    // "Session not found" (host client: "Failed to send message: Session not
    // found") and the resume-failure form "Session <id> not found".
    return /session(\s+\S+)?\s+not\s+found/i.test(err.message)
  }

  /** Stop a chat session's live streaming: drop the SSE subscription, the tick, and the indicator. */
  private stopSession(session: ManagedSession): void {
    this.cancelRecoveryWake(session)
    session.sseUnsubscribe?.()
    session.connector.releaseSession(session.context)
  }

  private cancelRecoveryWake(session: ManagedSession): void {
    if (!session.recoveryWake) return
    background(taskManager().cancel(session.recoveryWake), { name: 'integration-manager.cancel-restore-stream' })
    session.recoveryWake = undefined
  }

  private async teardownManagedSession(integrationId: string, chatId: string, opts?: { archive?: string }): Promise<void> {
    this.noteSessionClear(opts?.archive)
    const key = this.getChatSessionKey(integrationId, chatId)
    const managed = this.chatSessions.get(key)
    if (managed) this.stopSession(managed)
    this.chatSessions.delete(key)
    if (opts?.archive) {
      this.lastSessionTouch.delete(opts.archive)
      try { await archiveIntegrationSession(opts.archive) } catch { /* best-effort */ }
    }
  }

  private async clearChatSession(
    integrationId: string,
    chatId: string,
  ): Promise<void> {
    this.replacedSessions.delete(this.getChatSessionKey(integrationId, chatId))
    try {
      const chatSession = await getIntegrationSession(integrationId, chatId)
      if (chatSession) {
        await this.teardownManagedSession(integrationId, chatId, { archive: chatSession.id })
      }
    } catch (err) {
      console.error('[AgentIntegrationManager] Error during session clear:', err)
      reportError(err, 'clear-session', { integrationId, chatId })
    }

    await this.deliver(integrationId, chatId, { type: 'session-reset' }).catch(() => {})
  }

  /** Clear a chat session by its DB row ID (called from API route). */
  async clearSessionById(sessionId: string): Promise<void> {
    this.noteSessionClear(sessionId)
    await this.deliveries.cancelSession(sessionId)
    for (const [key, managed] of this.chatSessions) {
      const { id: integrationId } = managed.integration
      const chatId = managed.chatId
      const chatSession = await getIntegrationSession(integrationId, chatId)
      if (chatSession?.id === sessionId) {
        this.stopSession(managed)
        this.chatSessions.delete(key)
        this.replacedSessions.delete(key)
        break
      }
    }
  }

  /**
   * Send the "you're approved" notice to an external chat.
   * Best-effort: exceptions are captured but do NOT roll back the approval.
   */
  async notifyAccessApproved(integrationId: string, externalId: string): Promise<void> {
    const conn = this.connections.get(integrationId)
    if (!conn) return
    try {
      await this.deliver(integrationId, externalId, { type: 'access-approved' })
    } catch (e) {
      captureException(e, { tags: { component: COMPONENT, operation: 'approve-notice' }, level: 'warning' })
    }
  }

  /**
   * Tear down the managed chat session for a revoked external chat:
   * unsubscribes SSE delivery and archives the DB session row.
   */
  async releaseExternalSession(integrationId: string, externalId: string): Promise<void> {
    await this.deliveries.cancel(integrationId, externalId)
    const session = await getIntegrationSession(integrationId, externalId)
    if (!session) return
    await this.teardownManagedSession(integrationId, externalId)
    await archiveIntegrationSession(session.id)
  }

  /**
   * Reconcile running sessions against current access (called when approval is
   * enabled). Tears down any active session whose chat is no longer allowed, so
   * a flip to require-approval immediately gates previously-public conversations.
   */
  async reconcileAccess(integrationId: string): Promise<void> {
    const sessions = await listIntegrationSessions(integrationId)
    for (const session of sessions) {
      if (session.archivedAt) continue
      if (!(await this.isAllowed(integrationId, session.externalId))) {
        await this.releaseExternalSession(integrationId, session.externalId)
      }
    }
  }

  /** Pre-warm the agent container so it's ready when the user's message arrives. */
  private preWarmContainer(agentSlug: string): void {
    background(agents.require(agentSlug).then((agent) => agent.container.start()).catch(() => {
      // Best-effort — if it fails, the normal message flow will handle the error
    }), { name: 'integration-manager.pre-warm-container' })
  }

  // ── SSE event handling ────────────────────────────────────────────

  /**
   * `integration` is the installation as this event's access check read it
   * (see enqueueSSEEvent); none means the chat may not receive the event.
   */
  private async handleSSEEvent(integrationId: string, chatId: string, event: unknown, sessionId: string, integration: AgentIntegrationRecord | undefined): Promise<void> {
    const key = this.getChatSessionKey(integrationId, chatId)
    // Read here, after the check's awaits: the chat can be cleared during them.
    const session = this.chatSessions.get(key)
    if (!session) return

    // Fail closed: never forward agent output to a chat that is no longer allowed.
    // Teardown normally unsubscribes on revoke/deny, but this guards the window
    // where an event is already in flight when access is revoked.
    if (!integration) return

    if (session.sessionId !== sessionId) return // discard output queued before rotation
    const eventType = (event as { type?: string } | null)?.type
    if (eventType === 'session_active' || eventType === 'session_idle' || eventType === 'session_error') session.recovered = true
    const context = routing(session.context, { integration })
    if (eventType === 'user_request_created' || eventType === 'user_request_resolved') {
      const parsed = integrationRequestEventSchema.safeParse(event)
      if (!parsed.success) return
      const data = parsed.data
      const scope = data.type === 'user_request_created' ? data.request.scope : data.scope
      if (scope.agentSlug !== integration.agentSlug || scope.sessionId !== sessionId) return
      await session.connector.deliver(context, data.type === 'user_request_created'
        ? { type: 'request-opened', request: data.request }
        : { ...data, type: 'request-resolved' })
      return
    }
    const type = eventType === 'session_idle' ? 'turn-completed' : eventType === 'session_error' ? 'turn-failed' : 'runtime'
    await session.connector.deliver(context, { type, event })
  }

  // ── Interactive response handling ─────────────────────────────────

  private async handleInteractiveResponse(
    integrationId: string,
    event: IntegrationResponseEvent,
  ): Promise<void> {
    const { requestId: toolUseId, externalId: chatId, value: response } = event
    if (!chatId || !(await this.isAllowed(integrationId, chatId))) return // revoked/stale keyboard, or missing identity → fail closed

    const integration = await getIntegration(integrationId)
    if (!integration) return

    const actor = await agents.require(integration.agentSlug)
    const open = await actor.inputs.get(toolUseId)
    if (open?.scope.sessionId && open.scope.sessionId !== (await getIntegrationSession(integrationId, chatId))?.sessionId) {
      if (event.onReviewResult) event.onReviewResult(false)
      else await this.replyAlreadyHandled(integrationId, chatId, toolUseId)
      return
    }

    // Handle proxy review decisions (tool approval requests)
    if (event.requestKind === 'review') {
      const reviewId = toolUseId
      if (response !== 'allow' && response !== 'deny') return
      const decision = response

      try {
        // Bound to this integration's agent: the id rides in from a chat
        // client, and submit returns false for a review that is
        // settled, of another kind, or another agent's.
        const reviews = actor.inputs.reviews
        // Read before submitting (the review is gone after), only to audit a
        // rule decision — never in the way of the decision itself.
        let proposal: NonNullable<Awaited<ReturnType<typeof reviews.get>>>['ruleProposal']
        try {
          proposal = (await reviews.get(reviewId))?.ruleProposal
        } catch {
          proposal = undefined
        }
        const settled = await reviews.submit(reviewId, decision as 'allow' | 'deny')
        event.onReviewResult?.(settled)
        if (!settled && !event.onReviewResult) await this.replyAlreadyHandled(integrationId, chatId, toolUseId)
        if (settled && proposal) {
          await auditRuleDecision({
            proposal, approved: decision === 'allow', agentSlug: integration.agentSlug, via: 'chat', extra: { integrationId },
          })
        }
      } catch (err) {
        console.error(`[AgentIntegrationManager] Failed to submit review decision:`, err)
        reportError(err, 'review-decision', { integrationId, reviewId, decision })
      }
      return
    }

    // The same gate for container inputs. A card whose request was settled
    // elsewhere — answered in the app, cancelled by the next turn, invalidated
    // with a dead subagent — keeps live-looking buttons in chat; without this
    // the press buffers an earlyResult in the container that nothing will ever
    // consume, and the user walks away believing they answered. Not-open,
    // held by another press and not-this-agent's (the actor holds only its
    // own) collapse to the same reply on purpose: each means the button did
    // nothing, and distinguishing them would confirm to one chat that another
    // agent holds that id. The answer is one op of the actor: it claims the
    // request, so exactly one presser wins, and checks it is still open after
    // starting the container, so a decision on another surface meanwhile is
    // not answered again into a container that has nothing parked.
    if (!(await this.isAllowed(integrationId, chatId))) {
      await this.replyAlreadyHandled(integrationId, chatId, toolUseId)
      return
    }
    // A way to verify it's you (loginWaysCard): the host clicks it on the page.
    if (open?.kind === 'login') {
      const label = answeredWayLabel(response)
      const picked = label && open.scope.sessionId
        ? await pickLoginWay({ agentSlug: integration.agentSlug, sessionId: open.scope.sessionId, toolUseId, pick: { label } }).catch((error: unknown) => {
            reportError(error, 'pick-login-way', { integrationId, toolUseId })
            return null
          })
        : null
      if (picked?.ok) event.onAnswered?.()
      else await this.replyAlreadyHandled(integrationId, chatId, toolUseId)
      return
    }
    let answer = await actor.inputs.answer(toolUseId, response)
    if (answer === 'not-open' && await this.recoverOpenQuestion(integration, chatId, toolUseId)) {
      answer = await actor.inputs.answer(toolUseId, response)
    }
    if (answer === 'answered') event.onAnswered?.()
    else if (answer === 'undeliverable') reportError(new Error('Resolve input failed'), 'resolve-input', { integrationId, toolUseId })
    else await this.replyAlreadyHandled(integrationId, chatId, toolUseId)
  }

  /**
   * Register again a question the chat's container is still parked on. A
   * restarted host has forgotten its open requests until something reads the
   * session, and a relay holds presses through the restart, so a press can be
   * the first to ask. The container is the authority on what it waits for.
   * The session is reattached first, so the rest of the turn reaches the chat.
   */
  private async recoverOpenQuestion(integration: AgentIntegrationRecord, chatId: string | undefined, toolUseId: string): Promise<boolean> {
    const actor = await agents.require(integration.agentSlug)
    // A stopped container waits on nothing: its questions ended with it.
    if (!chatId || await actor.inputs.recentResolution(toolUseId) || (await actor.container.status()).status !== 'running') return false
    const row = await getIntegrationSession(integration.id, chatId)
    if (!row) return false
    let parked: { inputType: string; sessionId?: string } | undefined
    try {
      const response = await actor.container.fetch('/inputs/pending')
      if (!response.ok) return false
      parked = containerPendingInputsSchema.parse(await response.json()).find(input => input.toolUseId === toolUseId)
    } catch (error) {
      reportError(error, 'recover-open-question', { integrationId: integration.id, toolUseId })
      return false
    }
    // Chat answers questions, and only those of its own session.
    if (parked?.inputType !== 'question' || (parked.sessionId && parked.sessionId !== row.sessionId)) return false
    if (!(await this.recoverSessionContext(integration.id, chatId, this.generationOf(integration.id), row.sessionId))) return false
    // Marked recovered, like transcript recovery's: the chat already has its
    // card. Not parked again if it settled on another surface while this looked.
    const registered = await actor.inputs.register(
      { id: toolUseId, kind: 'question', scope: { sessionId: row.sessionId }, blocking: true, payload: { recovered: true } },
      { unlessRecentlyResolved: true },
    )
    return registered !== null
  }

  /**
   * Tell the chat that the button it just pressed is dead. Best-effort and
   * deliberately vague about why: silence is the failure mode this replaces —
   * a user who pressed Allow and got nothing back has no way to know whether
   * the agent is thinking or the press was swallowed.
   */
  private async replyAlreadyHandled(integrationId: string, chatId: string | undefined, requestId: string): Promise<void> {
    if (!chatId) return
    const connector = this.connections.get(integrationId)?.connector
    if (!connector) return
    try {
      await this.deliver(integrationId, chatId, { type: 'request-settled', requestId })
    } catch (err) {
      console.error('[AgentIntegrationManager] Failed to send already-handled notice:', err)
    }
  }

  // ── Notifications ──────────────────────────────────────────────────

  private emitNotification(
    integration: AgentIntegrationRecord,
    event: 'connected' | 'disconnected' | 'error',
    detail?: string,
  ): void {
    background(import('@shared/lib/notifications/notification-manager').then(({ notificationManager }) => {
      const name = integration.name || `${integration.provider} bot`
      const sessionId = integration.id
      background(notificationManager.triggerChatIntegrationEvent(
        sessionId, integration.agentSlug, name, event, detail,
      ).catch(() => {}), { name: 'integration-manager.trigger-notification' })
    }).catch(() => {}), { name: 'integration-manager.emit-notification' })
  }
}

async function integrationSessionOptions(
  integration: AgentIntegrationRecord,
  systemPrompt?: string,
): Promise<Omit<CreateSessionOptions, 'initialMessage'>> {
  const { getSettings } = await import('@shared/lib/config/settings')
  const { getSecretEnvVars } = await import('@shared/lib/services/secrets-service')
  const { resolveSessionDefaults } = await import('@shared/lib/services/session-defaults')

  const availableEnvVars = await getSecretEnvVars(integration.agentSlug)
  const { models, resolve, agentEnvVars } = await resolveSessionDefaults(await getSettings(), integration.agentSlug)
  const resolved = await resolve({ model: integration.model, llmProviderId: integration.llmProviderId, effort: integration.effort, speed: integration.speed })
  return {
    customEnvVars: agentEnvVars,
    availableEnvVars: availableEnvVars.length > 0 ? availableEnvVars : undefined,
    model: resolved.model,
    llmProviderId: resolved.llmProviderId,
    browserModel: models.browserModel,
    dashboardBuilderModel: models.dashboardBuilderModel,
    effort: resolved.effort,
    ...(resolved.speed ? { speed: resolved.speed } : {}),
    ...(systemPrompt ? { systemPrompt } : {}),
  }
}

// One application-wide coordinator. Legacy imports re-export this same instance.
const globalForManager = globalThis as unknown as { agentIntegrationManager?: AgentIntegrationManager }
export const agentIntegrationManager = globalForManager.agentIntegrationManager ?? new AgentIntegrationManager()
if (process.env.NODE_ENV !== 'production') globalForManager.agentIntegrationManager = agentIntegrationManager
