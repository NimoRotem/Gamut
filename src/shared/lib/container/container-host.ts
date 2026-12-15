/**
 * The container host: this machine's container layer, and what is not
 * per-agent about it. Runtime readiness and image pulls, the runner setting,
 * and the fallout of a force-stop that kills the shared VM.
 *
 * It knows nothing about agents. A local agent's actor asks it for a
 * `ContainerRuntime` (`createRuntime`) and holds it; the host keeps track of
 * the runtimes it made only to tell them of what happens to the machine
 * under all of them: the runner changed, the shared VM was killed. Whether an
 * agent runs, and stopping it, is asked of the agent's actor (see
 * `all-agents.ts` for the questions asked of every agent at once). Only the
 * actor package imports this module: everything else imports
 * `containerHost` from `@shared/lib/agent-actor` for the host-level calls.
 */
import { ContainerRuntime, type RuntimeAgent, type RuntimeHost } from './container-runtime'
import {
  checkAllRunnersAvailability,
  checkImageExists,
  pullImage,
  canBuildImage,
  buildImage,
  startRunner,
  refreshRunnerAvailability,
  clearRunnerAvailabilityCache,
  reconcileRunnerState,
  getRunnerDisplayName,
  getContainerClientClass,
  getCliCommand,
  getAvailableDiskSpace,
  MIN_IMAGE_DISK_SPACE_BYTES,
  type ContainerRunner,
} from './client-factory'
import { ensureLimaReady } from './lima-container-client'
import { CONTAINER_RUNNER_IDS, type ImagePullProgress, type RuntimeReadiness } from './types'
import { globalFeed } from '@shared/lib/notifications/global-feed'
import { WEBHOOK_RELAY_CHANGED_EVENT, getWebhookRelay, watchWebhookRelay, type WebhookRelayService } from '@shared/lib/webhook-relay'
import { getSettings, mutateSettings, type AppSettings } from '@shared/lib/config/settings'
import type { ResourceLevel, RuntimeCapacity } from './resource-levels'
import path from 'path'
import { getAgentWorkspaceDir, getAgentsDataDir } from '@shared/lib/config/data-dir'
import { captureException, captureMessage, addErrorBreadcrumb } from '@shared/lib/error-reporting'
import { background } from '@shared/lib/background'

export class ContainerHost {
  /** The runtimes this host made and that were not dropped since. */
  private readonly runtimes = new Set<ContainerRuntime>()

  /** Optional callback invoked before a container is stopped (e.g. to close host browser) */
  onBeforeContainerStop: ((agentId: string) => Promise<void>) | null = null

  /** Unified runtime readiness state */
  private _readiness: RuntimeReadiness = process.env.E2E_MOCK === 'true'
    ? { status: 'READY', message: 'Ready (E2E mock)', pullProgress: null }
    : { status: 'CHECKING', message: 'Checking runtime availability...', pullProgress: null }

  /** What runtimes see of the host. */
  private readonly hooks: RuntimeHost = (() => {
    const self = this
    return {
      // A getter, so a hook set after the first runtime exists still applies.
      get onBeforeContainerStop() {
        return self.onBeforeContainerStop
      },
      afterForceStop: (slug: string) => self.afterForceStop(slug),
      disposed: (runtime: ContainerRuntime) => void self.runtimes.delete(runtime),
    }
  })()

  /** A runtime for the agent whose actor hands over `agent`, for this machine's runner. Never does I/O. */
  createRuntime(slug: string, agent: RuntimeAgent): ContainerRuntime {
    const runtime = new ContainerRuntime(slug, this.hooks, agent, getWebhookRelay().kind !== 'unavailable')
    this.runtimes.add(runtime)
    return runtime
  }

  /** The resource levels a runner (the configured one unless named) offers an agent, each with the warning that holds here. */
  resourceLevels(settings: AppSettings, runner = settings.container.containerRunner as ContainerRunner): Promise<ResourceLevel[]> {
    return getContainerClientClass(runner).describeResourceLevels(settings)
  }

  /** What all of a runner's containers share, when a person sets it outside this app. */
  resourceCapacity(settings: AppSettings, runner = settings.container.containerRunner as ContainerRunner): Promise<RuntimeCapacity | null> {
    return getContainerClientClass(runner).describeResourceCapacity(settings)
  }

  /**
   * Where an agent's workspace lives on this machine. A host capability, not
   * an actor operation: its callers open the folder in the OS file manager
   * and point Chrome's downloads at it, both things only this machine can do.
   * An actor whose files are elsewhere has no such path.
   */
  workspaceHostPath(slug: string): string {
    return getAgentWorkspaceDir(slug)
  }

  /**
   * The agent's directory on this machine, above its workspace. Host-only, for
   * the one thing kept there: the agent's volumes file.
   */
  agentHostPath(slug: string): string {
    return path.join(getAgentsDataDir(), slug)
  }

  // The runner setting changed (or everything was stopped): every runtime is
  // forgotten, and each agent's actor makes a new one on its next use.
  // Does NOT stop running containers — stop them first if needed.
  //
  // A runtime whose container is starting is kept: the start records its
  // outcome on the runtime it began on, and dropping that runtime would leave
  // the container it brings up running but unknown to its agent, so nothing
  // would count it as running or stop it on quit. Only its client is dropped,
  // so the next one is built for the runner configured now.
  clearRuntimes(): void {
    for (const runtime of [...this.runtimes]) {
      if (runtime.isStarting()) runtime.resetClient()
      else runtime.drop()
    }
  }

  /** Publishes the webhook relay's status to clients. */
  watchWebhookRelay(relay: WebhookRelayService): () => void {
    return watchWebhookRelay(relay, {
      broadcast: (status) => globalFeed.publish({ type: WEBHOOK_RELAY_CHANGED_EVENT, status }),
    })
  }

  /**
   * A force-stop killed the shared runtime VM (e.g., Lima QEMU process):
   * 1. Mark ALL other running containers as stopped — they died with the VM
   * 2. Clear stale runner availability cache so ensureImageReady sees the dead VM
   * 3. Re-check runtime readiness so the VM restarts in the background
   */
  private afterForceStop(slug: string): void {
    for (const other of this.runtimes) {
      if (other.slug === slug || other.getCachedInfo().status !== 'running') continue
      other.markAsStopped()
      other.sessions().markAllInactive({ settleRecovering: true })
      globalFeed.publish({
        type: 'agent_status_changed',
        agentSlug: other.slug,
        status: 'stopped',
      })
    }

    // Alert the user that we had to kill the VM
    globalFeed.publish({
      type: 'system_alert',
      level: 'warning',
      title: 'Container runtime restarting',
      body: 'The agent was unresponsive and required force-stopping the container runtime. All running agents have been stopped. The runtime will restart automatically.',
    })

    clearRunnerAvailabilityCache()

    background(this.ensureImageReady().catch((err) => {
      console.error('[ContainerHost] Failed to re-check readiness after force stop:', err)
    }), { name: 'container-host.ensure-image-ready' })
  }

  /**
   * Get the current runtime readiness state. In a process that runs no readiness check
   * (`deriveReadiness`), a runner that needs no local image reads as ready once its
   * deployment set it up (its environment configures it), until a readiness is set here:
   * that is all the check would find, so one org's API on many isolates never shows
   * "Checking runtime availability" forever.
   */
  getReadiness(): RuntimeReadiness {
    if (this.readinessDerived && !this.readinessChecked) return this.derivedReadiness() ?? this._readiness
    return this._readiness
  }

  /** Called by a process that runs no readiness check, because it is not on the machine where the containers run. */
  deriveReadiness(): void {
    this.readinessDerived = true
  }

  private readinessDerived = false
  /** Set once a readiness is set in this process; from then on that one is reported. */
  private readinessChecked = false

  private derivedReadiness(): RuntimeReadiness | null {
    const runner = CONTAINER_RUNNER_IDS.find((id) => {
      const client = getContainerClientClass(id)
      return !client.requiresLocalImage && client.isEligible()
    })
    return runner ? { status: 'READY', message: `Ready (${getRunnerDisplayName(runner)})`, pullProgress: null } : null
  }

  /** Reset readiness to CHECKING state and broadcast. Used when restarting a runtime.
   *  Skips reset if an image pull is in progress to avoid losing pull progress UI. */
  resetReadiness(message = 'Restarting runtime...'): void {
    if (this._readiness.status === 'PULLING_IMAGE') {
      return
    }
    this.setReadiness({
      status: 'CHECKING',
      message,
      pullProgress: null,
    })
  }

  /**
   * Clear a CHECKING banner after a failed start/install and broadcast.
   * Skips if an image pull is in progress (same guard as resetReadiness).
   */
  markRuntimeUnavailable(message: string): void {
    if (this._readiness.status === 'PULLING_IMAGE') {
      return
    }
    this.setReadiness({
      status: 'RUNTIME_UNAVAILABLE',
      message,
      pullProgress: null,
    })
  }

  /**
   * Broadcast start/install progress while status stays CHECKING.
   * Reuses pullProgress so existing readiness UI can show phase + optional %.
   * Skips no-op duplicates and never overrides an in-flight image pull.
   */
  updateStartProgress(progress: ImagePullProgress): void {
    if (this._readiness.status === 'PULLING_IMAGE') {
      return
    }
    const prev = this._readiness.pullProgress
    if (
      this._readiness.status === 'CHECKING' &&
      prev?.status === progress.status &&
      prev?.percent === progress.percent
    ) {
      return
    }
    this.setReadiness({
      status: 'CHECKING',
      message: progress.status,
      pullProgress: progress,
    })
  }

  /** Update readiness state and broadcast change via SSE. */
  private setReadiness(readiness: RuntimeReadiness): void {
    this._readiness = readiness
    this.readinessChecked = true
    globalFeed.publish({
      type: 'runtime_readiness_changed',
      readiness,
    })
  }

  /**
   * Check runtime availability and image readiness.
   * Pulls the image if it doesn't exist locally.
   * Updates readiness state throughout and broadcasts via SSE.
   */
  async ensureImageReady(): Promise<void> {
    // In E2E mock mode, skip real runtime checks and report ready immediately
    if (process.env.E2E_MOCK === 'true') {
      this.setReadiness({
        status: 'READY',
        message: 'Ready (E2E mock)',
        pullProgress: null,
      })
      return
    }

    const settings = await getSettings()
    const image = settings.container.agentImage

    // Step 1: Check configured runner availability
    // We check the *configured* runner specifically (not a fallback) because
    // a runtime's getClient() always builds for the configured runner.
    let configuredRunner = settings.container.containerRunner as ContainerRunner

    this.setReadiness({
      status: 'CHECKING',
      message: `Checking ${getRunnerDisplayName(configuredRunner)} availability...`,
      pullProgress: null,
    })

    let allAvailability = await checkAllRunnersAvailability()
    let runnerStatus = allAvailability.find((r) => r.runner === configuredRunner)

    // If the runner is already running, check for stale runtime state (e.g. old Lima VM).
    // This is the only path that catches a stale-but-running VM, since startRunner()
    // (which normally handles version checks) is skipped when the VM is already up.
    if (runnerStatus?.running) {
      try {
        const rebuilt = await reconcileRunnerState(configuredRunner)
        if (rebuilt) {
          clearRunnerAvailabilityCache()
          allAvailability = await checkAllRunnersAvailability()
          runnerStatus = allAvailability.find((r) => r.runner === configuredRunner)
        }
      } catch (error: any) {
        // reconcile → ensureLimaReady can throw — e.g. a wedged Lima VM surfaces a
        // recoverable error instead of a destructive rebuild. Don't let it escape
        // ensureImageReady (whose callers only .catch+log), which would leave the
        // readiness spinner stuck forever. Surface it as unavailable.
        captureException(error, {
          tags: { component: 'runtime', operation: 'reconcile' },
          extra: { runner: configuredRunner },
        })
        this.setReadiness({
          status: 'RUNTIME_UNAVAILABLE',
          message: error?.message || `Failed to reconcile ${getRunnerDisplayName(configuredRunner)} runtime.`,
          pullProgress: null,
        })
        return
      }
    }

    if (!runnerStatus?.available) {
      // Auto-start runtimes that support it (Apple Container, Lima, WSL2)
      // TODO the "isAutoStartable" property should live in runtime implementation, not here!
      if ((configuredRunner === 'apple-container' || configuredRunner === 'lima' || configuredRunner === 'wsl2') && runnerStatus?.installed && !runnerStatus?.running) {
        this.setReadiness({
          status: 'CHECKING',
          message: `Starting ${getRunnerDisplayName(configuredRunner)} runtime...`,
          pullProgress: null,
        })

        const startResult = await startRunner(configuredRunner)
        if (startResult.success) {
          addErrorBreadcrumb({ category: 'runtime', message: `${configuredRunner} start initiated, polling for availability` })
          // Poll for runtime to become available
          // Lima VM / WSL2 distro boot can take up to ~30s, Apple Container ~15s
          const maxPollSeconds = (configuredRunner === 'lima' || configuredRunner === 'wsl2') ? 60 : 15
          let available = false
          for (let i = 0; i < maxPollSeconds; i++) {
            await new Promise((r) => setTimeout(r, 1000))
            const refreshed = await refreshRunnerAvailability()
            const status = refreshed.find((r) => r.runner === configuredRunner)
            if (status?.available) {
              available = true
              break
            }
          }

          if (!available) {
            const timeoutErr = new Error(`${getRunnerDisplayName(configuredRunner)} runtime failed to start within ${maxPollSeconds}s`)
            captureException(timeoutErr, {
              tags: { component: 'runtime', operation: 'start-timeout' },
              extra: { runner: configuredRunner, pollSeconds: maxPollSeconds },
            })
            this.setReadiness({
              status: 'RUNTIME_UNAVAILABLE',
              message: `${getRunnerDisplayName(configuredRunner)} runtime failed to start in time.`,
              pullProgress: null,
            })
            return
          }
          // Fall through to image check below
        } else {
          this.setReadiness({
            status: 'RUNTIME_UNAVAILABLE',
            message: `Failed to start ${getRunnerDisplayName(configuredRunner)} runtime: ${startResult.message}`,
            pullProgress: null,
          })
          return
        }
      } else {
        // Configured runner not available — check if another runner is already running and auto-switch
        const alternativeRunner = allAvailability.find((r) => r.available && r.runner !== configuredRunner)
        if (alternativeRunner) {
          console.log(`Configured runner ${configuredRunner} not available, auto-switching to ${alternativeRunner.runner}`)
          const unavailableRunner = configuredRunner
          configuredRunner = alternativeRunner.runner as ContainerRunner
          // Switch only away from the runner found unavailable: one the user
          // picked during the availability check above stands. Each runtime's
          // getClient() reads the runner while its container is not running,
          // and replaces a client built for another one on its next use.
          const switched = await mutateSettings((s) => {
            if (s.container.containerRunner !== unavailableRunner) return false
            s.container.containerRunner = configuredRunner
          })
          configuredRunner = switched.container.containerRunner as ContainerRunner
        } else {
          const displayName = getRunnerDisplayName(configuredRunner)
          const detail = !runnerStatus?.installed
            ? `${displayName} is not installed.`
            : `${displayName} is not running. Please start it and refresh.`
          this.setReadiness({
            status: 'RUNTIME_UNAVAILABLE',
            message: detail,
            pullProgress: null,
          })
          return
        }
      }
    }

    const effectiveRunner = configuredRunner

    if (!getContainerClientClass(effectiveRunner).requiresLocalImage) {
      this.setReadiness({
        status: 'READY',
        message: `Ready (${getRunnerDisplayName(effectiveRunner)})`,
        pullProgress: null,
      })
      return
    }

    // Step 2: Check if image exists
    this.setReadiness({
      status: 'CHECKING',
      message: `Checking if image ${image} exists...`,
      pullProgress: null,
    })

    const exists = await checkImageExists(effectiveRunner, image)

    if (exists) {
      this.setReadiness({
        status: 'READY',
        message: 'Ready',
        pullProgress: null,
      })
      return
    }

    // Step 3: Pre-flight disk space check
    try {
      const availableBytes = await getAvailableDiskSpace()
      if (availableBytes < MIN_IMAGE_DISK_SPACE_BYTES) {
        const availableGB = (availableBytes / (1024 * 1024 * 1024)).toFixed(1)
        const requiredGB = (MIN_IMAGE_DISK_SPACE_BYTES / (1024 * 1024 * 1024)).toFixed(0)
        captureMessage('Insufficient disk space for image pull', {
          level: 'info',
          tags: { component: 'runtime', operation: 'disk-space-check' },
          extra: { availableGB: parseFloat(availableGB), requiredGB: parseInt(requiredGB), runner: effectiveRunner },
        })
        this.setReadiness({
          status: 'ERROR',
          message: `Insufficient disk space: ${availableGB} GB available, at least ${requiredGB} GB required to download the agent image. Free up disk space and try again.`,
          pullProgress: null,
        })
        return
      }
    } catch (err) {
      console.warn('[ContainerHost] Disk space check failed, proceeding anyway:', err)
    }

    // Step 4: Build or pull the image
    // In dev mode (agent-container directory exists), build locally.
    // In production (no build context), pull from registry.
    const shouldBuild = canBuildImage()
    const actionLabel = shouldBuild ? 'Building' : 'Pulling'

    this.setReadiness({
      status: 'PULLING_IMAGE',
      message: `${actionLabel} image ${image}...`,
      pullProgress: { status: `Starting ${actionLabel.toLowerCase()}...`, percent: null, completedLayers: 0, totalLayers: 0 },
    })

    let lastBroadcastTime = 0
    const THROTTLE_MS = 500

    const MAX_PULL_RETRIES = 2
    const RETRY_DELAY_MS = 3000

    const isTransientSshError = (error: unknown): boolean => {
      const msg = error instanceof Error ? error.message : String(error)
      return msg.includes('exit code 255') || msg.includes('kex_exchange_identification') || msg.includes('Connection reset by peer')
    }

    // Pulls killed by the stall watchdog (pullImage in client-factory) are
    // retryable: the registry content store keeps completed layers, so a
    // retry resumes roughly where the wedged download stopped.
    const isRetryablePullError = (error: unknown): boolean => {
      const msg = error instanceof Error ? error.message : String(error)
      return isTransientSshError(error) || msg.includes('Image pull stalled')
    }

    const doImageAction = (onProgress: (progress: ImagePullProgress) => void) => {
      const imageAction = shouldBuild ? buildImage : pullImage
      return imageAction(effectiveRunner, image, onProgress)
    }

    const progressCallback = (progress: ImagePullProgress) => {
      const now = Date.now()
      if (now - lastBroadcastTime >= THROTTLE_MS) {
        this.setReadiness({
          status: 'PULLING_IMAGE',
          message: `${actionLabel} image ${image}...`,
          pullProgress: progress,
        })
        lastBroadcastTime = now
      }
    }

    for (let attempt = 0; attempt <= MAX_PULL_RETRIES; attempt++) {
      try {
        await doImageAction(progressCallback)

        this.setReadiness({
          status: 'READY',
          message: 'Ready',
          pullProgress: null,
        })

        // Clean up old images after a successful pull (fire-and-forget)
        const lastColon = image.lastIndexOf(':')
        if (lastColon > 0 && !shouldBuild) {
          const registry = image.substring(0, lastColon)
          const currentTag = image.substring(lastColon + 1)
          const ClientClass = getContainerClientClass(effectiveRunner)
          background(ClientClass.removeOldImages(getCliCommand(effectiveRunner), registry, currentTag).catch((error: unknown) => {
            console.warn('[ContainerHost] Image cleanup failed:', error)
          }), { name: 'container-host.remove-old-images' })
        }
        return
      } catch (error) {
        const errMsg = error instanceof Error ? error.message : String(error)

        // Only retry transient errors for pull operations (not builds)
        if (!shouldBuild && attempt < MAX_PULL_RETRIES && isRetryablePullError(error)) {
          console.warn(`[ContainerHost] Image pull failed (attempt ${attempt + 1}/${MAX_PULL_RETRIES + 1}), retrying in ${RETRY_DELAY_MS}ms:`, errMsg)
          addErrorBreadcrumb({ category: 'container', message: 'Image pull transient failure, will retry', data: { attempt, errMsg, runner: effectiveRunner } })

          // For Lima runner, attempt VM recovery before retrying
          if (effectiveRunner === 'lima') {
            try {
              await ensureLimaReady()
            } catch (limaErr) {
              console.warn('[ContainerHost] Lima recovery attempt failed:', limaErr)
            }
          }

          await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS))
          lastBroadcastTime = 0

          this.setReadiness({
            status: 'PULLING_IMAGE',
            message: `${actionLabel} image ${image} (retry ${attempt + 1})...`,
            pullProgress: { status: 'Retrying...', percent: null, completedLayers: 0, totalLayers: 0 },
          })
          continue
        }

        // Non-retryable or exhausted retries. pullImage/buildImage capture
        // their own failures at the throw site (flagged sentryCaptured) —
        // don't emit a second event for the same error.
        console.error(`[ContainerHost] Failed to ${actionLabel.toLowerCase()} image ${image}:`, errMsg)
        if (!(error as { sentryCaptured?: boolean })?.sentryCaptured) captureException(error, {
          tags: { component: 'runtime', operation: shouldBuild ? 'image-build' : 'image-pull' },
          extra: { image, runner: effectiveRunner, attempt },
        })
        this.setReadiness({
          status: 'ERROR',
          message: `Failed to ${actionLabel.toLowerCase()} image: ${errMsg}`,
          pullProgress: null,
        })
        return
      }
    }
  }
}

// Export singleton instance
// Use globalThis to persist across hot reloads in development
const globalForHost = globalThis as unknown as {
  containerHost: ContainerHost | undefined
}

const host: ContainerHost = globalForHost.containerHost ?? new ContainerHost()
export const containerHost = host

if (process.env.NODE_ENV !== 'production') {
  globalForHost.containerHost = containerHost
}

// Note: Graceful shutdown handlers are registered in the application entry point
// (src/main/index.ts for Electron, src/web/server.ts for web)
// This avoids side effects at module import time and allows proper cleanup coordination
