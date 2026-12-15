/**
 * One agent's container on this machine: its client, cached status, start and
 * stop, health warnings, and recovery from an unexpected death.
 *
 * The agent's actor holds its runtime in its state, and the container host
 * makes it (`ContainerHost.createRuntime`). Nothing else imports this module.
 * A runtime knows only its own agent: what it needs of the agent (live
 * sessions, idle alarm, container watch, instructions) its actor hands it as
 * `RuntimeAgent`, and what spans every agent on the machine (the hook before a
 * stop, force-stop fallout) is the host's, reached through `RuntimeHost`.
 */
import { z } from 'zod'
import { createContainerClient } from './client-factory'
import { ActivityClock } from './activity-clock'
import type { IdleAlarm } from './idle-alarm'
import type { ContainerWatch } from './container-watch'
import type {
  ContainerClient,
  ContainerConfig,
  ContainerInfo,
  ContainerRunner,
  HealthCheckResult,
  StopOptions,
} from './types'
import { healthMonitor } from './health-monitor'
import { db } from '@shared/lib/db'
import { agentConnectedAccounts, connectedAccounts } from '@shared/lib/db/schema'
import { eq } from 'drizzle-orm'
import { getOrCreateProxyToken } from '@shared/lib/proxy/token-store'
import { getOrCreateHostToken } from '@shared/lib/container/host-token-store'
import { getSettings } from '@shared/lib/config/settings'
import { displayNameFromInstructions } from '@shared/lib/utils/agent-display-name'
import type { ContainerSessionOwner, RuntimeSessions } from './agent-sessions-access'
import type { RuntimeFatalKind } from './runtime-death'
import { globalFeed } from '@shared/lib/notifications/global-feed'
import { endComputerUseSessions } from '@shared/lib/computer-use/executor'
import { captureException, captureMessage } from '@shared/lib/error-reporting'
import { background } from '@shared/lib/background'
import { resolveTimezoneForAgent } from '@shared/lib/services/timezone-resolver'
import { firstCopies, getMounts, listVolumes, remounted, remountedRows } from '@shared/lib/services/mount-service'
import type { ContainerVolume, MountedVolume, NotMountedReason, NotMountedVolume } from '@shared/lib/types/mount'
import { isPlatformComposioActiveFrom } from '@shared/lib/composio/client'
import { getDefaultAccountProvider } from '@shared/lib/account-providers/provider-factory'
import { getAgentOfferedProviders } from '@shared/lib/account-providers/service-catalog'
import { platformAccessTokenFrom } from '@shared/lib/services/platform-auth-service'
import { mergeCustomEnvVars } from './reserved-env-vars'
import { runsInAppSandbox } from '@shared/lib/facts/capabilities'
import { getServerCapabilities, getServerFacts } from '@shared/lib/facts/server-facts'
import { buildConnectedAccountsProjection, listAgentMcpConnections } from './connection-runtime-projections'
import { recoverFromUnexpectedDeath } from './runtime-recovery'
import { prepareVolumeStop, syncVolumes } from './volume-stop'
import { requestWasNotDispatched } from './message-dispatch-error'

/**
 * Max age (in ms) of a cached 'running' status before ensureRunning re-verifies
 * liveness with a /health round-trip. The cache has no TTL of its own, so a
 * container that died externally would otherwise report 'running' forever and
 * the next sendMessage/createSession would throw "Container is not running".
 * Default: 10 seconds — short enough to catch external death between requests,
 * long enough to avoid a health probe on every back-to-back message. */
const RUNNING_STATUS_TTL_MS = parseInt(
  process.env.CONTAINER_RUNNING_STATUS_TTL_SECONDS || '10',
  10
) * 1000

/** Cached container status */
interface CachedContainerStatus {
  status: 'running' | 'stopped'
  port: number | null
  lastSyncedAt: number
}

/** What a runtime needs from the host: what spans every agent on the machine. */
export interface RuntimeHost {
  /** Runs before a container is stopped (e.g. to close the host browser). */
  readonly onBeforeContainerStop: ((slug: string) => Promise<void>) | null
  /**
   * A stop had to force-kill the shared runtime VM, so every other container
   * died with it. The host marks them stopped, alerts the user, and re-checks
   * readiness so the VM restarts.
   */
  afterForceStop(slug: string): void
  /** The runtime was dropped: the host forgets it. */
  disposed(runtime: ContainerRuntime): void
}

/** What a runtime needs from its agent, which the agent's actor holds. */
export interface RuntimeAgent {
  readonly sessionOwner?: ContainerSessionOwner
  /** The agent's live sessions, as the runtime marks and recovers them. */
  readonly sessions: RuntimeSessions
  /**
   * Puts the container to sleep once it is idle. The actor's own: the runtime
   * only tells it when the container is up and when it is down.
   */
  readonly idleAlarm: Pick<IdleAlarm, 'arm' | 'disarm'>
  /** Checks whether the container runs, and its health while it does. */
  readonly containerWatch: ContainerWatch
  /** The agent's instructions document (`AGENTS.md`), for the display name a start gives the container; null when it has none. */
  instructions(): Promise<string | null>
  /** The id of the resource level picked for the agent, read at each start; null when none was picked. */
  resourceLevel?(): Promise<string | null>
  /** The container stopped: the agent's computer-use sessions end with it, so no app stays held. */
  clearComputerUseApp(): void
  /** Forget this runtime: the agent's actor makes a new one on its next use. */
  forgetRuntime(): void
}

const healthVolumesSchema = z.object({ status: z.literal('ok'), volumes: z.array(z.string()) })

// What rclone is started with. A change to the name shown, a note or a source label needs no new mount.
function mountShape({ volumeName: _name, sourceLabel: _source, agentNote: _note, ...mount }: ContainerVolume): string {
  return JSON.stringify(mount)
}

function notMountedAll(volumes: ContainerVolume[], reason: NotMountedReason): NotMountedVolume[] {
  return volumes.map(({ name }) => ({ name, reason }))
}

async function readUnmounted(client: ContainerClient, volumes: ContainerVolume[], port: number | null): Promise<NotMountedVolume[]> {
  const health = healthVolumesSchema.safeParse(await client.health(port ?? undefined).catch(() => null))
  // Without a report, nothing says the volumes mounted.
  if (!health.success) return notMountedAll(volumes, 'not confirmed')
  return notMountedAll(volumes.filter((v) => !health.data.volumes.includes(v.volumeId)), 'failed in the agent')
}

export class ContainerRuntime {
  /** The drives last sent to the container, at its start or a sync: a later list is compared with it to spot a remount. */
  private sentVolumes: ContainerVolume[] = []
  /** False only when the container holds no drive: its start sent none and no sync has posted one since. */
  private volumesPresent: boolean | undefined
  /** The attachments at the last sync, so one gone since (a global drive an own attachment replaced) still has its record reset. */
  private syncedRows: MountedVolume[] = []
  /** Attachments a change is about to remove, left out of every sync until it has run. */
  private readonly releasing = new Set<string>()
  private driveSync: Promise<void> | null = null
  private driveSyncOwed = false
  private client: ContainerClient | null = null
  /** The runner `client` was built for. */
  private clientRunner: ContainerRunner | null = null
  /**
   * Orders getClient's runner reads: each takes the next number before it
   * reads, and `clientDecidedBy` is the newest read that has landed. A read
   * that started before it never replaces the client that read decided on.
   */
  private clientReads = 0
  private clientDecidedBy = 0
  /** Cached container status - avoids repeated docker inspect calls */
  private cached: CachedContainerStatus | null = null
  /**
   * When this container was last busy: its start, the last keep-alive, the
   * last session activity. Every mark re-arms the agent's idle alarm, which
   * its actor owns; nothing here touches the filesystem.
   */
  private readonly activity = new ActivityClock()
  /** Cached health warnings */
  private healthWarnings: HealthCheckResult[] = []
  /** The drives this start went without, and why. A stop or the next start clears them. */
  private missingDrives: NotMountedVolume[] = []
  /** The fatal result a deferred recovery is to report, until it does. */
  private lastFatal: RuntimeFatalKind = null
  /** Being stopped — skip health checks, sync, and connection error recovery */
  private stopping = false
  /** In-flight ensureRunning promise — deduplicates concurrent start requests */
  private starting: Promise<ContainerClient> | null = null
  /** Counts starts, stops and disposal: a start whose number moved on was overtaken and no longer owns the banner. */
  private lifecycle = 0
  /**
   * Dropped by the host. The client this runtime handed out may still be held
   * elsewhere (the live sessions' stream subscriptions, a stop in flight) and its
   * callbacks land here; a disposed runtime answers none of them, so a
   * container dying after the eviction cannot start recovery through a runtime
   * the host no longer knows about.
   */
  private disposed = false
  /**
   * Running on a container env that a setting change replaced. The host marks
   * every running runtime when a platform token changes; a stop or the next start clears it.
   */
  private stale = false
  /** The start that has read this agent's drives. A drive change after it reaches the agent through a drive sync. */
  private drivesReadIn: number | null = null

  constructor(
    readonly slug: string,
    private readonly host: RuntimeHost,
    private readonly agent: RuntimeAgent,
    private readonly webhookRelayAvailable: boolean,
  ) {}

  /**
   * The container client. While the container is starting, running or
   * stopping, that is the client starting, running or stopping it, returned
   * without reading the settings: only that client can reach and stop its
   * container, so a runner change made anywhere (another process, or a write
   * here that did not clear the runtimes) takes effect at the next start.
   * (The settings route refuses a runner change while agents run.) Otherwise
   * the runner is read on every call, and a client built for another runner
   * is replaced. A start in flight keeps the client it was handed, as it does
   * after `resetClient`.
   *
   * `configuredRunner` is the runner a caller working through many runtimes
   * read once for all of them (the host's start-up). It stands in for this
   * call's read when there is no client yet or the client is for that
   * runner; a client for another runner is re-checked with a read of its own.
   */
  async getClient(configuredRunner?: ContainerRunner): Promise<ContainerClient> {
    if (this.client && this.holdsContainer()) return this.client
    if (configuredRunner !== undefined && (!this.client || configuredRunner === this.clientRunner)) {
      if (!this.client) {
        this.client = createContainerClient(this.clientConfig(), configuredRunner)
        this.clientRunner = configuredRunner
        this.clientDecidedBy = ++this.clientReads
        this.watch()?.start()
      }
      return this.client
    }
    const read = ++this.clientReads
    const runner = (await getSettings()).container.containerRunner as ContainerRunner
    // Reading was an await: the container may have started on the client meanwhile.
    if (this.client && (runner === this.clientRunner || read < this.clientDecidedBy || this.holdsContainer())) {
      this.clientDecidedBy = Math.max(this.clientDecidedBy, read)
      return this.client
    }
    if (this.client) {
      console.log(`[ContainerRuntime] Container runner for ${this.slug} changed from ${this.clientRunner} to ${runner}; using a new client`)
    }
    this.client = createContainerClient(this.clientConfig(), runner)
    this.clientRunner = runner
    this.clientDecidedBy = read
    this.watch()?.start()
    return this.client
  }

  /** The client's container is (or may be) running: starting, stopping, or last seen running. */
  private holdsContainer(): boolean {
    return this.starting !== null || this.stopping || this.cached?.status === 'running'
  }

  private clientConfig(): ContainerConfig {
    return {
      agentId: this.slug,
      sessionOwner: this.agent.sessionOwner,
      onConnectionError: () => {
        if (this.disposed) return
        if (this.stopping) return
        if (this.starting) return
        // No pre-snapshot here: the orchestrator snapshots synchronously, and
        // a join during an in-flight recovery queues a re-run that catches
        // sessions that became active in between.
        this.handleUnexpectedDeath()
      },
      // MicroVM dead-generation replace (and similar) must restart through the
      // runtime so starts share the in-flight promise and rebuild env from the DB.
      restartAgent: () => (this.disposed ? Promise.resolve() : this.restartAgent()),
    }
  }

  /** Whether a client has been created (the container has been touched). */
  hasClient(): boolean {
    return this.client !== null
  }

  /**
   * Forget the client and nothing else: the next getClient() builds one for
   * the runner configured then. A start in flight keeps the client it was
   * handed and still records its outcome here.
   */
  resetClient(): void {
    this.client = null
    this.clientRunner = null
  }

  isStopping(): boolean {
    return this.stopping
  }

  isStarting(): boolean {
    return this.starting !== null
  }

  /** This agent's live sessions, as the runtime marks and recovers them. */
  sessions(): RuntimeSessions {
    return this.agent.sessions
  }

  /**
   * A session's agent process reported a fatal result. When the client will
   * recover the turn (it restarts the dead generation), the kind is kept for
   * the recovery to report.
   */
  fatalResult(client: ContainerClient | undefined, kind: Exclude<RuntimeFatalKind, null>): 'settle' | 'defer_for_recovery' {
    const plan = client?.onFatalResult(kind) ?? 'settle'
    if (plan === 'defer_for_recovery') this.lastFatal = kind
    return plan
  }

  private consumeLastFatal(): RuntimeFatalKind {
    const kind = this.lastFatal
    this.lastFatal = null
    return kind
  }

  handleUnexpectedDeath(restrictToSessionIds?: string[]): void {
    if (this.disposed) return
    const slug = this.slug
    background(recoverFromUnexpectedDeath({
      agentId: slug,
      isStopping: () => this.stopping,
      getClient: () => this.getClient(),
      restartAgent: () => this.restartAgent(),
      ensureRunning: () => this.ensureRunning(),
      snapshotMidTurnSessions: (_agentId, restrict) => this.sessions().claimMidTurnForRecovery(restrict),
      consumeLastFatal: () => this.consumeLastFatal(),
      settleRecoveringSessions: (ids) => this.sessions().settleRecovering(ids),
      markRecovered: (ids) => this.sessions().markRecovered(ids),
      takeCoalescedUserMessages: (id) => this.sessions().takeCoalesced(id),
      isSessionRecovering: (id) => this.sessions().isRecovering(id),
      isSubscribed: (id) => this.sessions().isSubscribed(id),
      subscribeToSession: (sessionId, client, containerSessionId) =>
        this.sessions().subscribe(sessionId, client, containerSessionId),
      inDeliveryTurn: (sessionId, work) => this.sessions().inDeliveryTurn(sessionId, work),
      restrictToSessionIds,
      syncAgentStatus: async () => {
        try {
          await this.syncAgentStatus()
        } catch (err) {
          console.error(`[ContainerRuntime] Failed to sync status after connection error:`, err)
          this.markAsStopped()
          this.sessions().markAllInactive()
          globalFeed.publish({
            type: 'agent_status_changed',
            agentSlug: slug,
            status: 'stopped',
          })
        }
      },
    }).catch((err) => {
      console.error(`[ContainerRuntime] Unexpected-death recovery failed for ${slug}:`, err)
      captureException(err, {
        tags: { area: 'container', op: 'runtime.recover.unhandled' },
        extra: { agentId: slug },
      })
    }), { name: 'container-runtime.recover-unexpected-death' })
  }

  private assertNotStopping(op: 'start' | 'restart'): void {
    if (this.stopping) {
      throw new Error(`Cannot ${op} agent ${this.slug} while it is stopping`)
    }
  }

  // A stop, a later start, or a runner change since this start began owns the agent now.
  private assertCurrent(lifecycle: number): void {
    if (lifecycle !== this.lifecycle) {
      throw new Error(`Cannot finish starting agent ${this.slug}: a stop or a later start overtook it`)
    }
  }

  // Single-flight restart used by runtime clients that tear down a dead generation.
  private async restartAgent(): Promise<void> {
    this.assertNotStopping('restart')
    if (this.starting) {
      await this.starting
      return
    }
    const client = await this.getClient()
    // Reading the runner was an await: a stop or another start may have begun meanwhile.
    this.assertNotStopping('restart')
    if (this.starting) {
      await this.starting
      return
    }

    this.markAsStopped()
    // Dead generation had live sessions; clear isActive before the new start
    // (same as stopContainer — replace does not go through stopContainer).
    this.sessions().markAllInactive()
    globalFeed.publish({
      type: 'agent_status_changed',
      agentSlug: this.slug,
      status: 'stopped',
    })
    await this.trackStart(this.doStartContainer(client))
  }

  /**
   * Hold a start as the in-flight one until it settles, then arm the idle
   * alarm: there is nothing to sleep while a start is in flight. A start that
   * failed is seen as not running, so the alarm finds nothing to wait for,
   * and the status check reads its container again.
   */
  private async trackStart(startPromise: Promise<ContainerClient>): Promise<void> {
    this.starting = startPromise
    try {
      await startPromise
    } catch (error) {
      // Nothing runs on the drives a failed start read, so a mark made during it means nothing.
      if (this.starting === startPromise) {
        this.stale = false
        this.missingDrives = []
      }
      // A start that failed can still leave its container running: read it again.
      if (!this.disposed) this.watch()?.start()
      throw error
    } finally {
      // A later start that replaced this one clears and arms for itself when it settles.
      if (this.starting === startPromise) this.starting = null
      if (this.starting === null) this.agent.idleAlarm.arm()
    }
  }

  /**
   * Get cached container info. Returns cached status if available,
   * otherwise returns stopped (will be corrected on next sync).
   */
  getCachedInfo(): ContainerInfo {
    if (this.cached) {
      return { status: this.cached.status, port: this.cached.port }
    }
    // Default to stopped if not in cache
    return { status: 'stopped', port: null }
  }

  /**
   * Update cached container status. Called after start/stop operations.
   * The agent's actor checks the container's health while it is seen running.
   */
  updateCachedStatus(status: 'running' | 'stopped', port: number | null): void {
    this.cached = { status, port, lastSyncedAt: Date.now() }
    if (status === 'running') {
      this.watch()?.startHealth()
    } else {
      this.stale = false
      this.missingDrives = []
      this.sentVolumes = []
      this.volumesPresent = undefined
      this.syncedRows = []
      // A release a change never restored ends with the container it was for, however it stopped.
      this.releasing.clear()
      this.agent.containerWatch.stopHealth()
    }
  }

  markStale(): void {
    this.stale = true
  }

  isStale(): boolean {
    return this.stale
  }

  /** Running, or starting past its drive read: either way a drive change reaches it through a drive sync. */
  holdsDrives(): boolean {
    return this.cached?.status === 'running' || (this.starting !== null && this.drivesReadIn === this.lifecycle)
  }

  /**
   * Brings the container's drives in line with the agent's, with no restart. A start
   * past its drive read syncs once it runs; one before it reads the drives itself.
   * One sync runs at a time, the latest list wins, and a stop or a later start ends it.
   * `release` names attachments a change is about to remove: every sync leaves them out
   * until the change's caller `restore`s them, so the drive can upload before it goes.
   */
  syncDrives(change: { release?: string[]; restore?: string[] } = {}): Promise<void> {
    for (const id of change.release ?? []) this.releasing.add(id)
    for (const id of change.restore ?? []) this.releasing.delete(id)
    if (!this.holdsDrives()) return Promise.resolve()
    this.driveSyncOwed = true
    return this.driveSync ??= (async () => {
      try {
        await this.starting?.catch(() => {})
        while (this.driveSyncOwed && this.cached?.status === 'running' && !this.stopping && !this.disposed) {
          this.driveSyncOwed = false
          await this.syncDrivesOnce(this.lifecycle)
        }
      } finally {
        this.driveSync = null
      }
    })()
  }

  private async syncDrivesOnce(lifecycle: number): Promise<void> {
    const slug = this.slug
    const listed = await listVolumes(slug)
    const rows = await getMounts(slug)
    const client = await this.getClient()
    if (lifecycle !== this.lifecycle) return
    const volumes = listed.volumes.filter((v) => !this.releasing.has(v.volumeId))
    if (client.volumeRunFlags() === null) {
      this.missingDrives = [...listed.notMounted, ...notMountedAll(volumes, 'not supported here')]
      globalFeed.publish({ type: 'agent_updated', agentSlug: slug })
      return
    }
    // A drive still attached whose source is unwell stays as it is mounted.
    const leave = rows.map((row) => row.id).filter((id) => !this.releasing.has(id) && !volumes.some((v) => v.volumeId === id))
    const sent = new Map(this.sentVolumes.map((v) => [v.volumeId, v]))
    const replaced = volumes.filter((v) => sent.has(v.volumeId) && mountShape(sent.get(v.volumeId)!) !== mountShape(v))
    const leaving = replaced.length > 0 || this.sentVolumes.some((v) => !volumes.some((w) => w.volumeId === v.volumeId) && !leave.includes(v.volumeId))
    const staying = volumes.filter((v) => !replaced.includes(v)).map((v) => v.volumeId)
    // Drives leaving come out in a post that mounts nothing: a removal's drain and a mount's wait do not both fit one post.
    // A replaced drive's per-mount state then resets between its old mount and its new one, and sessions hear of it once, after the full list.
    if (leaving && volumes.length > 0 && !await this.postDrives(client, rows, [], [...leave, ...staying], lifecycle, replaced.length > 0)) return
    const mounted = await this.postDrives(client, rows, volumes, leave, lifecycle)
    if (!mounted) return
    this.sentVolumes = [...volumes, ...this.sentVolumes.filter((v) => leave.includes(v.volumeId))]
    this.missingDrives = [...listed.notMounted, ...notMountedAll(volumes.filter((v) => !mounted.includes(v.volumeId)), 'failed in the agent')]
    globalFeed.publish({ type: 'agent_updated', agentSlug: slug })
    this.readAfterFirstCopy(listed.notMounted)
  }

  /** A drive still making its first copy is read again once the copy lands, which mounts it. */
  private readAfterFirstCopy(notMounted: NotMountedVolume[]): void {
    const slug = this.slug
    // A retry of a failed first copy still reports the old failure, so any preparing reason counts.
    if (notMounted.some((volume) => volume.reason.startsWith('preparing'))) background(firstCopies(slug).then(() => listVolumes(slug)), { name: 'container-runtime.read-after-first-copy' })
  }

  /** The ids mounted after the container took the list, or null when it could not: the agent is then marked for a restart. */
  private async postDrives(client: ContainerClient, rows: MountedVolume[], volumes: ContainerVolume[], leave: string[], lifecycle: number, quiet = false): Promise<string[] | null> {
    if (volumes.length > 0) this.volumesPresent = true
    for (let attempt = 1; ; attempt++) {
      if (lifecycle !== this.lifecycle) return null
      try {
        const mounted = await syncVolumes(client, this.slug, volumes, leave, quiet)
        if (lifecycle !== this.lifecycle) return null
        // A drive the reply does not list has no mount: its record is reset, so no later mount reads or keeps an old one's.
        const seen = new Map([...this.syncedRows, ...rows].map((row) => [row.id, row]))
        remountedRows(this.slug, [...seen.values()].filter((row) => !mounted.includes(row.id)))
        this.syncedRows = rows
        return mounted
      } catch (error) {
        if (lifecycle !== this.lifecycle) return null
        // Only a request that never reached the container is asked again: an answer would be the same, and one cut off or timed out may still be mounting.
        if (attempt < 2 && requestWasNotDispatched(error)) continue
        console.warn(`[ContainerRuntime] Could not change ${this.slug}'s drives live; it needs a restart:`, error)
        this.markStale()
        globalFeed.publish({ type: 'agent_updated', agentSlug: this.slug })
        return null
      }
    }
  }

  /**
   * Mark the container as stopped in cache (e.g., when connection fails).
   * Prefer using stopContainer() which also stops the actual container.
   */
  markAsStopped(): void {
    this.updateCachedStatus('stopped', null)
    this.activity.reset()
    this.agent.idleAlarm.disarm()
  }

  /**
   * Stop the container and update all related state.
   * This is the preferred way to stop a container - handles cache, broadcasts, and session state.
   *
   * Marks the runtime as "stopping" so health checks, status sync, and connection
   * error handlers stop spawning CLI commands into a potentially overloaded VM.
   */
  async stopContainer(options?: StopOptions): Promise<void> {
    const slug = this.slug
    // Mark as stopping immediately to prevent health checks / sync from spawning
    // more CLI processes into an overloaded VM
    this.stopping = true
    this.lifecycle++
    this.starting = null
    // A stop on purpose: a session mid-turn ends now, as stopped, before the
    // container goes and drops its socket, which would read as a crash.
    if (!options?.afterFatalError) this.sessions().markAllStopped()

    let forceStopUsed = false
    // Default true: if stop() throws, preserve prior behavior of marking the
    // agent stopped. Only the explicit force-stop-disabled bail returns false.
    let stopped = true

    try {
      // The client that started the container is the one that can stop it,
      // even if the runner setting has moved on since; only a runtime without
      // one builds a client for the runner configured now.
      const client = this.client ?? await this.getClient()
      if (this.volumesPresent !== false) await prepareVolumeStop(client, slug)
      // Stop the host browser before the container so it closes gracefully
      // instead of getting a "socket hang up" when the container dies
      const beforeStop = this.host.onBeforeContainerStop
      if (beforeStop) {
        await beforeStop(slug).catch((err) => {
          console.warn(`[ContainerRuntime] Pre-stop hook failed for ${slug}:`, err)
        })
      }

      const result = await client.stop(options)
      forceStopUsed = result.forceStopUsed
      // Only an explicit `false` (stop+kill timed out with force-stop disabled)
      // means the container is still running; anything else counts as stopped.
      stopped = result.stopped ?? true
    } finally {
      this.stopping = false

      if (!stopped) {
        // stop+kill timed out and force-stop was disabled (auto-sleep): the
        // container is still running. Leave cached status untouched so the UI
        // and the next auto-sleep sweep see reality, and skip the stopped-side
        // effects below.
        console.warn(
          `[ContainerRuntime] Stop incomplete for ${slug}; container still running, will retry next cycle`
        )
      } else {
        // Update cached status
        this.markAsStopped()

        // Mark all sessions for this agent as inactive
        this.sessions().markAllInactive({ settleRecovering: true })

        // The agent's computer-use sessions end with it, and their cursors with them.
        this.agent.clearComputerUseApp()
        background(endComputerUseSessions({ agentSlug: slug }).catch(() => {}), { name: 'container-runtime.end-computer-use' })  // Best-effort, non-blocking

        // Broadcast status change so UI updates
        globalFeed.publish({
          type: 'agent_status_changed',
          agentSlug: slug,
          status: 'stopped',
        })
      }

      // If we had to force-kill the VM (e.g., Lima QEMU process), every other
      // container died with it: the host marks them stopped, alerts the user,
      // and re-checks readiness so the VM restarts in the background.
      if (forceStopUsed) {
        this.host.afterForceStop(slug)
      }
    }
  }

  /**
   * Sync this agent's status with reality by querying the runtime.
   * Broadcasts status change if the actual status differs from cached.
   *
   * Asks the client this runtime holds, without reading the runner: the
   * container it knows was started through that client. Only a runtime with
   * no client yet builds one for the runner configured now.
   */
  async syncAgentStatus(): Promise<ContainerInfo> {
    const slug = this.slug
    const client = this.client ?? await this.getClient()
    const previousStatus = this.cached?.status
    const info = await client.getInfoFromRuntime()

    // Don't update cache while a start is in-flight — Docker may report "running"
    // before the container's HTTP server is ready (health check hasn't passed yet)
    if (this.starting) return info
    // Dropped during the read: a "running" read would make the agent a new actor and watch.
    if (this.disposed) return info

    this.updateCachedStatus(info.status, info.port)

    if (info.status === 'running') {
      // Host restart clears in-memory start times. Floor the idle clock at
      // rediscovery so zero-session warm containers are still reaped.
      if (!this.activity.hasStarted()) this.activity.started()
      // The alarm waits again if it stopped: a sync (or a transient inspect
      // failure) that reported the container stopped disarmed it, and the
      // marks are still on the clock for it to count from. An alarm still
      // armed is left as it is.
      this.agent.idleAlarm.arm()
    } else {
      // Nothing to sleep while the container is not observed running. The
      // marks stay: if the report was a transient failure, the next running
      // sync arms from them again rather than from a fresh floor.
      this.agent.idleAlarm.disarm()
    }

    // Broadcast if status changed (e.g., container was stopped externally)
    if (previousStatus && previousStatus !== info.status) {
      console.log(`[ContainerRuntime] Status changed for ${slug}: ${previousStatus} -> ${info.status}`)
      globalFeed.publish({
        type: 'agent_status_changed',
        agentSlug: slug,
        status: info.status,
      })

      // If container stopped, mark sessions as inactive
      if (info.status === 'stopped') {
        this.sessions().markAllInactive()
      }
    }

    return info
  }

  /**
   * Run one health check against the running container and broadcast when
   * the warnings changed. Skipped while stopping or before any client exists.
   */
  async runHealthCheck(): Promise<void> {
    // Don't spawn CLI commands into an overloaded VM while it is being stopped
    if (this.stopping) return
    if (!this.client) return

    const stats = await this.client.getStats()
    if (!stats) return

    const warnings = healthMonitor.checkAll(this.slug, stats)
    const previous = this.healthWarnings

    // Broadcast only if warnings changed
    const changed = warnings.length !== previous.length ||
      warnings.some((w, i) => w.status !== previous[i]?.status || w.checkName !== previous[i]?.checkName)

    this.healthWarnings = warnings

    if (changed) {
      globalFeed.publish({
        type: 'container_health_changed',
        agentSlug: this.slug,
        warnings,
      })
    }
  }

  /**
   * Get cached health warnings.
   */
  getHealthWarnings(): HealthCheckResult[] {
    return this.healthWarnings
  }

  getMissingDrives(): NotMountedVolume[] {
    return this.missingDrives
  }

  /** A health read of a drive. True when it changed the reason of a drive this start went without. One fine now mounts at once. */
  noteDriveHealth(driveId: string, reason: NotMountedReason | null): boolean {
    const now = reason ?? 'ready after a restart'
    let changed = false
    this.missingDrives = this.missingDrives.map((drive) => {
      if (drive.driveId !== driveId || drive.reason === now) return drive
      changed = true
      return { ...drive, reason: now }
    })
    if (changed && reason === null) background(this.syncDrives(), { name: 'container-runtime.sync-drives' })
    return changed
  }

  // Ensure the container is running, starting it with connected accounts if needed
  // Returns the container client
  //
  // Note: User secrets are stored in the .env file in the workspace,
  // not passed as env vars. Only connected account tokens are injected.
  async ensureRunning(): Promise<ContainerClient> {
    const slug = this.slug
    this.assertNotStopping('start')
    if (this.starting) return this.starting

    let client = await this.getClient()
    // Reading the runner was an await: a stop or another start may have begun meanwhile.
    this.assertNotStopping('start')
    if (this.starting) return this.starting
    const cached = this.cached

    // Treat the cached 'running' status as authoritative only while it's fresh.
    // The cache has no liveness check, so a container that died externally would
    // keep reporting 'running'. Once the cached status ages past the TTL,
    // re-verify with a single /health round-trip before trusting it; if the
    // probe fails, fall through to (re)start.
    let needsStart = !cached || cached.status !== 'running'
    if (!needsStart && cached && Date.now() - cached.lastSyncedAt > RUNNING_STATUS_TTL_MS) {
      const healthy = await client.isHealthy(cached.port ?? undefined)
      this.assertNotStopping('start')
      if (healthy) {
        // Still alive — refresh the timestamp so we don't re-probe every request.
        this.updateCachedStatus('running', cached.port)
      } else {
        console.warn(`[ContainerRuntime] Cached 'running' status for ${slug} failed liveness check, (re)starting`)
        this.markAsStopped()
        needsStart = true
        // Not running after all: the start uses the runner configured now,
        // which getClient reads for a container that is not running.
        client = await this.getClient()
      }
    }

    if (needsStart) {
      // The liveness probe above is an await point, so another ensureRunning
      // call may have kicked off a start while we were probing. Re-check the
      // in-flight dedupe before starting so a liveness-triggered restart can't
      // double-start the container.
      this.assertNotStopping('start')
      if (this.starting) return this.starting

      await this.trackStart(this.doStartContainer(client))
    }

    return client
  }

  private async doStartContainer(client: ContainerClient): Promise<ContainerClient> {
    const slug = this.slug
    const lifecycle = ++this.lifecycle
    // A mark from an earlier start that failed does not carry into this one, which reads everything again.
    this.stale = false
    this.missingDrives = []
    // Read once for this start, and handed to the client's start with the env:
    // the image, the resource limits, the provider env and the platform token
    // all come from it. The next start reads again.
    const settings = await getSettings()
    // Pass proxy config and account metadata (no raw tokens)
    const envVars: Record<string, string> = {}

    // Set up proxy authentication
    const proxyToken = await getOrCreateProxyToken(slug)
    const hostApiBaseUrl = await client.getHostApiBaseUrl()
    envVars['PROXY_BASE_URL'] = `${hostApiBaseUrl}/api/proxy/${slug}`
    envVars['PROXY_TOKEN'] = proxyToken

    // X-Agent Work: cross-agent calls. Container POSTs to host with PROXY_TOKEN.
    envVars['SUPERAGENT_HOST_API_URL'] = `${hostApiBaseUrl}/api`
    envVars['SUPERAGENT_AGENT_SLUG'] = slug

    // Authenticates the HOST to the container API (the reverse direction of
    // PROXY_TOKEN, which the agent legitimately holds). The container server
    // strips this from its env before spawning the CLI.
    envVars['SUPERAGENT_HOST_TOKEN'] = await getOrCreateHostToken(slug)

    // Fetch connected accounts for this agent
    const accountMappings = await db
      .select({
        account: connectedAccounts,
      })
      .from(agentConnectedAccounts)
      .innerJoin(
        connectedAccounts,
        eq(agentConnectedAccounts.connectedAccountId, connectedAccounts.id)
      )
      .where(eq(agentConnectedAccounts.agentSlug, slug))

    // Build account metadata (names + IDs, no tokens)
    const accountMetadata = buildConnectedAccountsProjection(
      accountMappings.map(({ account }) => account),
    )
    envVars['CONNECTED_ACCOUNTS'] = JSON.stringify(accountMetadata)

    const mcpConfigs = await listAgentMcpConnections(slug, hostApiBaseUrl)

    if (mcpConfigs.length > 0) {
      envVars['REMOTE_MCPS'] = JSON.stringify(mcpConfigs)
    }

    // Pass host browser env vars if a host browser provider is selected.
    if (settings.app?.hostBrowserProvider) {
      envVars['AGENT_BROWSER_USE_HOST'] = '1'
      envVars['HOST_APP_URL'] = hostApiBaseUrl
      envVars['AGENT_ID'] = slug
    } else if (settings.app?.containerBrowserHighDpi) {
      envVars['BROWSER_HIGH_DPI'] = '1'
    }

    // What the start needs from the agent's workspace goes through the
    // agent's actor, never a host path: the workspace is wherever the actor
    // says it is.
    let agentName: string | undefined
    // The display name is attribution only; a start without it is still a start.
    try {
      agentName = displayNameFromInstructions(await this.agent.instructions())
    } catch (error) {
      console.warn(`[ContainerRuntime] Could not read the display name for ${slug}; starting without it:`, error)
    }

    // Set container timezone to the agent owner's timezone
    const tz = await resolveTimezoneForAgent(slug)
    envVars['TZ'] = tz

    // Tell the agent container which host OS is running (for script type selection)
    envVars['HOST_PLATFORM'] = process.platform
    // Whether agents get the computer-use and script tools: the same answer the
    // host gates them on, so the container never advertises what the host would
    // refuse. Always set, so a container can tell "no" from a host too old to say.
    const capabilities = getServerCapabilities()
    envVars['HOST_COMPUTER_USE'] = String(capabilities.canUseComputer)
    envVars['HOST_SCRIPTS'] = String(capabilities.canRunHostScripts)
    // The Mac App Store edition: the prompt tells agents what it leaves out.
    envVars['HOST_APP_SANDBOX'] = String(runsInAppSandbox(getServerFacts()))

    // Enable Composio webhook trigger tools when platform Composio is active
    const platformComposio = isPlatformComposioActiveFrom(settings)
    if (platformComposio) {
      envVars['COMPOSIO_PLATFORM_MODE'] = 'true'
    }
    // Discovery and account requests must offer the same services as /api/providers.
    // Toolkit slugs contain no commas; an empty string explicitly offers none.
    envVars['CONNECTED_ACCOUNT_TOOLKITS'] = getAgentOfferedProviders((await getDefaultAccountProvider()).name, platformComposio)
      .map((provider) => provider.slug)
      .join(',')

    // Webhook tools (custom endpoints, and Composio triggers with the flag
    // above) follow the relay, not Composio mode: a personal Composio key
    // must not take the endpoint tools away.
    // Always set, so a container can tell "unavailable" from a host too old to say.
    envVars['WEBHOOK_RELAY_AVAILABLE'] = String(this.webhookRelayAvailable)

    // Platform services (media, enrichment, search) only need the token.
    if (platformAccessTokenFrom(settings)) {
      envVars['PLATFORM_AUTH_ACTIVE'] = 'true'
    }

    // Inject user-defined custom env vars (set in global settings). Reserved
    // runtime keys are skipped so custom config can never clobber required
    // wiring (proxy auth, agent identity, connected accounts, etc.). See
    // reserved-env-vars.ts.
    mergeCustomEnvVars(envVars, settings.customEnvVars)

    envVars['CLAUDE_CODE_ATTRIBUTION_HEADER'] = '0'

    const listed = await listVolumes(slug, () => {
      // An overtaken start must not claim the drive read of the start that replaced it.
      this.assertCurrent(lifecycle)
      this.drivesReadIn = lifecycle
    })
    const canMount = listed.volumes.length > 0 && client.volumeRunFlags() !== null
    const notMounted = [...listed.notMounted, ...(canMount ? [] : notMountedAll(listed.volumes, 'not supported here'))]
    const volumes = canMount ? listed.volumes : []
    const resourceLevel = (await this.agent.resourceLevel?.()) ?? null
    // Set at the drive read, so a health read during the container start updates it.
    this.assertCurrent(lifecycle)
    this.missingDrives = notMounted

    // Start container (user secrets are in .env file in workspace).
    let volumesDropped = false
    let alreadyRunning = false
    const startedInfo = await client.start({
      envVars,
      agentName,
      settings,
      resourceLevel,
      volumes,
      onVolumesDropped: () => { volumesDropped = true },
      onAlreadyRunning: () => { alreadyRunning = true },
    })

    // Stop won the race: do not cache/broadcast running for a port about to die.
    this.assertNotStopping('start')

    // start() returns the port that just passed the runtime's health gate,
    // so don't immediately spawn another inspect/API request for the same
    // state. The runtime-query fallback covers clients that omit the
    // return, which the ContainerClient contract still allows. (Can't use
    // syncAgentStatus here — it is guarded against updates during startup.)
    const info = startedInfo ?? await client.getInfoFromRuntime()
    this.assertCurrent(lifecycle)
    this.updateCachedStatus(info.status, info.port)

    // The start is the first mark on the idle clock: it floors stale session
    // timestamps from before the previous sleep. trackStart arms the alarm
    // once this start is no longer in flight.
    this.activity.started()

    // Broadcast agent status change globally
    globalFeed.publish({
      type: 'agent_status_changed',
      agentSlug: slug,
      status: info.status,
    })

    // A container already running got its volumes from an earlier start: this read does not describe them.
    // A runtime replaced meanwhile (a runner change) no longer owns the banner.
    if (alreadyRunning || this.disposed) {
      this.missingDrives = []
      this.sentVolumes = []
      return client
    }
    this.syncedRows = await remounted(slug)
    this.sentVolumes = volumesDropped ? [] : volumes
    this.volumesPresent = !volumesDropped && volumes.length > 0
    let failed: NotMountedVolume[] = []
    if (volumesDropped) {
      failed = notMountedAll(volumes, 'start failed with folders')
    } else if (volumes.length > 0) {
      failed = await readUnmounted(client, volumes, info.port)
    }
    this.assertCurrent(lifecycle)
    if (!volumesDropped && failed.length > 0) {
      captureMessage('Agent container could not mount folders', {
        level: 'warning',
        tags: { component: 'volumes', operation: 'mount' },
        extra: { agentId: slug, count: failed.length },
      })
    }
    this.missingDrives = [...this.missingDrives, ...failed]
    if (this.missingDrives.length > 0) {
      console.warn(`[ContainerRuntime] ${this.missingDrives.length} volume(s) not mounted for ${slug}:`, this.missingDrives.map((v) => `${v.name} (${v.reason})`))
      globalFeed.publish({ type: 'agent_updated', agentSlug: slug })
    }
    this.readAfterFirstCopy(notMounted)

    return client
  }


  // Record a keep-alive ping (e.g. from an open dashboard) to prevent auto-sleep
  keepAlive(): void {
    this.activity.keepAlive()
  }

  /**
   * A session of this agent was sent to or written to at `at` (epoch ms).
   * The actor's session store reports every such write here, so the idle
   * clock follows the sessions without anyone re-reading their metadata.
   */
  noteSessionActivity(at: number = Date.now()): void {
    this.activity.sessionActivity(at)
  }

  /**
   * When this container was last busy — the latest of its start, the last
   * keep-alive and the last session activity — or undefined when none has
   * been recorded since it was last stopped or dropped.
   */
  lastActivityAt(): number | undefined {
    return this.activity.lastActivityAt()
  }

  /**
   * When this container last stopped being busy, or null while a session is
   * active or awaiting input, or while there is nothing to put to sleep: no
   * mark on the clock, or a container that is not running. What the idle
   * alarm decides on; see `ContainerOps.idleSince`.
   */
  idleSince(): number | null {
    return this.isBusy() ? null : (this.sleepableSince() ?? null)
  }

  /**
   * The clock as the alarm sees it: the last mark while the container is
   * running and neither starting nor stopping, otherwise nothing. A session
   * of a stopped agent is still written to (a message deleted, a transcript
   * appended), and that marks the clock, but the alarm must not stop a
   * container that is not there — or, worse, one that a later start is in the
   * middle of bringing up.
   */
  sleepableSince(): number | undefined {
    if (this.starting || this.stopping || this.getCachedInfo().status !== 'running') return undefined
    return this.activity.lastActivityAt()
  }

  /** The agent's container watch; none when the client's runner hears the container exit itself. */
  private watch(): ContainerWatch | undefined {
    return this.client?.reportsExits ? undefined : this.agent.containerWatch
  }

  private isBusy(): boolean {
    return (
      this.sessions().hasActive() ||
      this.sessions().hasAwaitingInput()
    )
  }

  /** What the idle alarm runs: stop without ever force-stopping the shared VM. */
  async sleepIdle(timeoutMs: number): Promise<void> {
    console.log(`[ContainerRuntime] Agent ${this.slug} idle for >${timeoutMs / 60_000}m, stopping...`)
    await this.stopContainer({
      stopTimeoutMs: 60_000,
      killTimeoutMs: 30_000,
      // Never force-stop the shared VM to reclaim one idle container — it would
      // kill every running agent. If stop+kill time out, leave it running; the
      // alarm retries.
      escalateToForceStop: false,
    })
  }

  /**
   * Have the agent forget this runtime, which disposes it: the agent's actor
   * makes a new one on its next use. Does not stop the container.
   */
  drop(): void {
    this.agent.forgetRuntime()
  }

  /**
   * Forget the client and every cached fact about the container. Does not
   * stop the container.
   */
  dispose(): void {
    this.host.disposed(this)
    this.volumesPresent = undefined
    this.disposed = true
    this.lifecycle++
    this.client = null
    this.clientRunner = null
    this.cached = null
    this.activity.reset()
    this.agent.idleAlarm.disarm()
    this.agent.containerWatch.stop()
    this.healthWarnings = []
    this.missingDrives = []
    this.stopping = false
    this.starting = null
    this.stale = false
  }

  /**
   * Synchronous stop for exit handlers where async isn't available. A runtime
   * that never created a client has nothing to stop.
   */
  stopSync(): void {
    if (!this.client) return
    try {
      this.client.stopSync()
      this.markAsStopped()
    } catch (error) {
      console.error(`Failed to stop container for agent ${this.slug} (sync):`, error)
    }
  }
}
