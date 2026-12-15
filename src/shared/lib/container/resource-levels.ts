/**
 * Resource levels: the CPU and memory an agent's container gets, picked per
 * agent from a list its container runtime defines, or from the deployment's
 * catalog (`AGENT_RESOURCE_CATALOG`) when it sets one.
 *
 * Each runtime class lists its own levels (`resourceLevels`) and adds a
 * warning to the ones that do not fit it as it is now
 * (`describeResourceLevels`). The first level is always the default. An agent
 * stores only a level id.
 */
import { z } from 'zod'
import type { AppSettings } from '@shared/lib/config/settings'

export const DEFAULT_RESOURCE_LEVEL_ID = 'default'

export interface ResourceLevel {
  id: string
  cpu: number
  /** In the form the runtime's `--memory` flag takes, e.g. `4g`. */
  memory: string
  /** Why the level does not fit the runtime as it is now. It never blocks the choice. */
  warning?: string
  managed?: boolean
  extraCost?: string
}

/** A level a runtime lists besides the default. */
export interface ResourceLevelSize {
  id: string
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

const catalogSchema = z.array(z.object({
  id: z.string().trim().min(1).max(64),
  cpu: z.number().positive().finite(),
  memoryMiB: z.number().int().positive(),
  instance: z.string().trim().min(1).optional(),
  extraCost: z.string().trim().max(160).transform((text) => text.replace(/^\+\s*/, '')).optional(),
})).min(1).max(128)

export function deploymentCatalog(raw: string | undefined, requireInstance = false) {
  if (!raw) return undefined
  let json: unknown
  try {
    json = JSON.parse(raw)
  } catch (error) {
    throw new Error('AGENT_RESOURCE_CATALOG is not valid JSON', { cause: error })
  }
  const entries = catalogSchema.parse(json)
  if (entries[0].id !== DEFAULT_RESOURCE_LEVEL_ID || new Set(entries.map(({ id }) => id)).size !== entries.length) {
    throw new Error('AGENT_RESOURCE_CATALOG must begin with default and use unique IDs')
  }
  if (requireInstance && entries.some((entry) => !entry.instance)) {
    throw new Error('Each Cloudflare resource needs an instance type')
  }
  return entries.map(({ id, cpu, memoryMiB, instance, extraCost }) => ({
    id, cpu, instance, managed: true,
    ...(extraCost ? { extraCost } : {}),
    memory: memoryMiB % 1024 === 0 ? `${memoryMiB / 1024}g` : `${memoryMiB}m`,
  }))
}

export const GIB = 1024 ** 3

/** The default level, then one level per size. */
export function buildResourceLevels(
  settings: AppSettings,
  sizes: readonly ResourceLevelSize[],
  warningFor?: (size: ResourceLevelSize) => string | undefined,
): ResourceLevel[] {
  const { cpu, memory } = settings.container.resourceLimits
  const levels: ResourceLevel[] = [{ id: DEFAULT_RESOURCE_LEVEL_ID, cpu, memory }]
  for (const size of sizes) {
    const warning = warningFor?.(size)
    levels.push({ id: size.id, cpu: size.cpu, memory: `${size.memoryGiB}g`, ...(warning ? { warning } : {}) })
  }
  return levels
}

/** The level with this id, or the runtime's default level when it lists none with it. */
export function resolveResourceLevel<T extends ResourceLevel>(levels: readonly T[], levelId: string | null | undefined): T {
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
