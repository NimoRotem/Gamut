import { describe, expect, it, vi } from 'vitest'
import { DockerContainerClient } from './docker-container-client'
import * as client from './base-container-client'
import type { AppSettings } from '@shared/lib/config/settings'
import { GIB, buildResourceLevels, deploymentCatalog, overCapacityWarning, resolveResourceLevel } from './resource-levels'

const settings = { container: { resourceLimits: { cpu: 2, memory: '4g' } } } as AppSettings
const large = { id: '4c-8g', cpu: 4, memoryGiB: 8 }

describe('buildResourceLevels', () => {
  it('lists the app-wide limit as the default level, then one level per size', () => {
    expect(buildResourceLevels(settings, [large])).toEqual([
      { id: 'default', cpu: 2, memory: '4g' },
      { id: '4c-8g', cpu: 4, memory: '8g' },
    ])
  })

  it('keeps the default distinct from an explicit choice of the same size', () => {
    const medium = { id: '2c-4g', cpu: 2, memoryGiB: 4 }
    expect(buildResourceLevels(settings, [medium, large])[0]).toEqual({ id: 'default', cpu: 2, memory: '4g' })
  })

  it('adds the warning the runtime gives for a size', () => {
    const levels = buildResourceLevels(settings, [large], (size) => (size.id === '4c-8g' ? 'Too large' : undefined))
    expect(levels[1]).toEqual({ id: '4c-8g', cpu: 4, memory: '8g', warning: 'Too large' })
  })
})

describe('resolveResourceLevel', () => {
  const levels = buildResourceLevels(settings, [large])

  it('finds the level by id', () => {
    expect(resolveResourceLevel(levels, '4c-8g').memory).toBe('8g')
  })

  it('falls back to the default level for no id, or an id the runtime does not list', () => {
    expect(resolveResourceLevel(levels, null).id).toBe('default')
    expect(resolveResourceLevel(levels, 'from-another-runtime').id).toBe('default')
  })
})

describe('overCapacityWarning', () => {
  it('warns when the size asks for more memory or more CPUs than there is', () => {
    expect(overCapacityWarning(large, { cpu: 4, memoryBytes: 4 * GIB }, 'Docker')).toBe('More than Docker has: 4 GB of memory, 4 CPUs.')
    expect(overCapacityWarning(large, { cpu: 2, memoryBytes: 16 * GIB }, 'Docker')).toBe('More than Docker has: 16 GB of memory, 2 CPUs.')
  })

  it('does not warn for a size that fits exactly', () => {
    expect(overCapacityWarning(large, { cpu: 4, memoryBytes: 8 * GIB }, 'Docker')).toBeUndefined()
  })
})

describe('deploymentCatalog', () => {
  const base = { id: 'default', cpu: 0.5, memoryMiB: 512 }
  const custom = { id: 'compute', cpu: 3, memoryMiB: 6144 }

  it('uses deployment order and falls back to the default when a choice disappears', () => {
    const levels = deploymentCatalog(JSON.stringify([base, custom]))!
    expect(resolveResourceLevel(levels, 'compute')).toMatchObject({ cpu: 3, memory: '6g' })
    expect(resolveResourceLevel(levels, 'removed')).toMatchObject({ id: 'default', cpu: 0.5, memory: '512m' })
    expect(deploymentCatalog(undefined)).toBeUndefined()
  })

  it('passes through optional cost text without assigning a price to other levels', () => {
    const levels = deploymentCatalog(JSON.stringify([base, { ...custom, extraCost: '+$0.10/h' }]))!
    expect(levels[0].extraCost).toBeUndefined()
    expect(levels[1].extraCost).toBe('$0.10/h')
  })

  it('rejects duplicate IDs, a missing default and missing Cloudflare instances', () => {
    expect(() => deploymentCatalog(JSON.stringify([base, base]))).toThrow()
    expect(() => deploymentCatalog(JSON.stringify([custom]))).toThrow()
    expect(() => deploymentCatalog(JSON.stringify([base]), true)).toThrow()
  })
})

describe('Docker resource levels', () => {
  it('uses one daemon response for both capacity and warnings', async () => {
    const info = vi.spyOn(client, 'execWithPath').mockResolvedValue({ stdout: `4 ${8 * GIB} Docker Desktop`, stderr: '' })
    try {
      const result = await DockerContainerClient.describeResourceLevels(settings)
      expect(info).toHaveBeenCalledTimes(1)
      expect(result.usesAppLimits).toBe(true)
      expect(result.capacity?.memoryBytes).toBe(8 * GIB)
      expect(result.levels.find((level) => level.id === '8c-16g')?.warning).toContain('More than Docker has')
    } finally {
      info.mockRestore()
    }
  })
})
