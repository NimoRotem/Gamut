import os from 'os'
import { BaseContainerClient, FUSE_RUN_FLAGS, checkCommandAvailable, execWithPath } from './base-container-client'
import type { ContainerConfig } from './types'
import type { AppSettings } from '@shared/lib/config/settings'
import { GIB, buildResourceLevels, overCapacityWarning, type CapacityManagement, type ResourceCapacity, type ResourceLevel, type ResourceLevelSize, type RuntimeCapacity } from './resource-levels'

const DOCKER_LEVEL_SIZES: readonly ResourceLevelSize[] = [
  { id: 'small', label: 'Small', cpu: 1, memoryGiB: 2 },
  { id: 'medium', label: 'Medium', cpu: 2, memoryGiB: 4 },
  { id: 'large', label: 'Large', cpu: 4, memoryGiB: 8 },
  { id: 'xlarge', label: 'Extra large', cpu: 8, memoryGiB: 16 },
]

const DOCKER_INFO_TIMEOUT_MS = 10_000

/** Docker Desktop's name for itself in `docker info`. */
const DOCKER_DESKTOP = 'Docker Desktop'

/** Docker Desktop has no link to its Resources page: this opens its window, and the hint says where to go. */
const DOCKER_DESKTOP_MANAGEMENT: CapacityManagement = {
  label: 'Open Docker Desktop',
  url: 'docker-desktop://dashboard/open',
  hint: 'In Docker Desktop: Settings → Resources',
}

/**
 * What the Docker daemon has for all its containers: Docker Desktop's VM, or
 * the machine on native Linux. Null when the daemon does not answer.
 */
async function readDockerCapacity(): Promise<(ResourceCapacity & { desktop: boolean }) | null> {
  try {
    const { stdout } = await execWithPath('docker info --format "{{.NCPU}} {{.MemTotal}} {{.OperatingSystem}}"', { timeoutMs: DOCKER_INFO_TIMEOUT_MS })
    const [cpuText, memoryText, ...operatingSystem] = stdout.trim().split(/\s+/)
    const cpu = Number(cpuText)
    const memoryBytes = Number(memoryText)
    if (!(cpu > 0) || !(memoryBytes > 0)) return null
    // The kernel keeps part of the VM's memory, so an 8 GB VM reports about 7.75 GiB.
    return { cpu, memoryBytes: Math.ceil(memoryBytes / GIB) * GIB, desktop: operatingSystem.join(' ') === DOCKER_DESKTOP }
  } catch {
    return null
  }
}

/**
 * Docker implementation of ContainerClient.
 */
export class DockerContainerClient extends BaseContainerClient {
  static readonly runnerName = 'docker'

  static resourceLevels(settings: AppSettings): ResourceLevel[] {
    return buildResourceLevels(settings, DOCKER_LEVEL_SIZES)
  }

  static async describeResourceLevels(settings: AppSettings): Promise<ResourceLevel[]> {
    const capacity = await readDockerCapacity()
    return buildResourceLevels(settings, DOCKER_LEVEL_SIZES, (size) => capacity ? overCapacityWarning(size, capacity, 'Docker') : undefined)
  }

  /** Docker Desktop's VM, which its own settings size. Native Docker has the whole machine: nothing to show. */
  static async describeResourceCapacity(_settings: AppSettings): Promise<RuntimeCapacity | null> {
    const capacity = await readDockerCapacity()
    if (!capacity?.desktop) return null
    return { cpu: capacity.cpu, memoryBytes: capacity.memoryBytes, manage: DOCKER_DESKTOP_MANAGEMENT }
  }

  constructor(config: ContainerConfig) {
    super(config)
  }

  public volumeRunFlags(): string {
    // Docker's default AppArmor profile denies mount, and the daemon's host may run AppArmor whatever the app's OS.
    return `${FUSE_RUN_FLAGS} --security-opt apparmor=unconfined`
  }

  protected getRunnerCommand(): string {
    return 'docker'
  }

  protected getAdditionalRunFlags(): string {
    // On Linux, host.docker.internal isn't available by default.
    // This flag maps it to the host gateway. On macOS/Windows Docker Desktop
    // this is a no-op since host.docker.internal already resolves.
    if (process.platform === 'linux') {
      return '--add-host=host.docker.internal:host-gateway'
    }
    return ''
  }

  /**
   * On native Linux, containers reach the host via the docker bridge gateway
   * (host.docker.internal:host-gateway), which is the host's own docker0
   * interface address — a real host interface, NOT loopback. A host-side proxy
   * exposing the loopback CDP port must bind that gateway IP, never 0.0.0.0
   * (SUP-217). On macOS/Windows, Docker Desktop forwards host.docker.internal to
   * the host's loopback, so no bridge bind is needed (null).
   */
  getHostBridgeIp(): string | null {
    if (process.platform !== 'linux') return null
    // docker0 is a host interface; its IPv4 address is the bridge gateway the
    // container reaches the host through.
    const docker0 = os.networkInterfaces()['docker0']
    const v4 = docker0?.find((addr) => addr.family === 'IPv4' && !addr.internal)
    return v4?.address ?? null
  }

  static debugCliCommand(): string {
    return 'docker'
  }

  /**
   * Check if Docker is available on the system.
   */
  static async isAvailable(): Promise<boolean> {
    return checkCommandAvailable('docker')
  }

  /**
   * Check if the Docker daemon is running and usable.
   */
  static async isRunning(): Promise<boolean> {
    try {
      await execWithPath('docker info')
      return true
    } catch {
      return false
    }
  }
}
