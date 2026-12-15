/**
 * Resource levels: the CPU and memory an agent's container gets, picked per
 * agent from a list its container runtime defines.
 *
 * Each runtime class lists its own levels (`resourceLevels`) and adds a
 * warning to the ones that do not fit it as it is now
 * (`describeResourceLevels`). The first level is always the default: the
 * app-wide limit in the settings, named after the size it equals when it
 * equals one (`Default (Small)`). An agent stores only a level id.
 */
import type { AppSettings } from '@shared/lib/config/settings'

export const DEFAULT_RESOURCE_LEVEL_ID = 'default'

export interface ResourceLevel {
  id: string
  label: string
  cpu: number
  /** In the form the runtime's `--memory` flag takes, e.g. `4g`. */
  memory: string
  /** Why the level does not fit the runtime as it is now. It never blocks the choice. */
  warning?: string
}

/** A level a runtime lists besides the default. */
export interface ResourceLevelSize {
  id: string
  label: string
  cpu: number
  memoryGiB: number
}

/** What a runtime has to give: the VM its containers share, or the machine. */
export interface ResourceCapacity {
  cpu: number
  memoryBytes: number
}

/** GET and PUT /api/agents/:id/resource-level answer with this. */
export interface AgentResourceLevelResponse {
  /** The level the agent's next start uses. */
  levelId: string
  levels: ResourceLevel[]
}

/** Where a person changes a runtime's capacity, when that is outside this app. */
export interface CapacityManagement {
  /** The link's text, e.g. `Open Docker Desktop`. */
  label: string
  url: string
  /** Where the setting is, e.g. `In Docker Desktop: Settings → Resources`. */
  hint: string
}

/** A runtime's capacity as shown to a person. */
export interface RuntimeCapacity extends ResourceCapacity {
  manage?: CapacityManagement
}

/** GET /api/settings/resource-levels answers with this. */
export interface ResourceLevelsResponse {
  /** The runtime's default level, then its sizes. */
  levels: ResourceLevel[]
  /** What all the runtime's containers share, when it is set outside this app. */
  capacity?: RuntimeCapacity
}

export const GIB = 1024 ** 3

/** The default level, then one level per size. */
export function buildResourceLevels(
  settings: AppSettings,
  sizes: readonly ResourceLevelSize[],
  warningFor?: (size: ResourceLevelSize) => string | undefined,
): ResourceLevel[] {
  const { cpu, memory } = settings.container.resourceLimits
  const same = sizes.find((size) => size.cpu === cpu && `${size.memoryGiB}g` === memory)
  const levels: ResourceLevel[] = [{ id: DEFAULT_RESOURCE_LEVEL_ID, label: same ? `Default (${same.label})` : 'Default', cpu, memory }]
  for (const size of sizes) {
    const warning = warningFor?.(size)
    levels.push({ id: size.id, label: size.label, cpu: size.cpu, memory: `${size.memoryGiB}g`, ...(warning ? { warning } : {}) })
  }
  return levels
}

/** The level with this id, or the runtime's default level when it lists none with it. */
export function resolveResourceLevel(levels: readonly ResourceLevel[], levelId: string | null | undefined): ResourceLevel {
  const fallback = levels[0]
  if (!fallback) throw new Error('A container runtime must list its default resource level')
  return levels.find((level) => level.id === levelId) ?? fallback
}

/** A warning when the size asks for more than `owner` has, e.g. `Docker`. */
export function overCapacityWarning(size: ResourceLevelSize, capacity: ResourceCapacity, owner: string): string | undefined {
  if (size.memoryGiB * GIB <= capacity.memoryBytes && size.cpu <= capacity.cpu) return undefined
  const gib = capacity.memoryBytes / GIB
  return `More than ${owner} has: ${Number.isInteger(gib) ? gib : gib.toFixed(1)} GB of memory, ${capacity.cpu} CPUs.`
}
