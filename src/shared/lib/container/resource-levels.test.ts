import { describe, expect, it } from 'vitest'
import type { AppSettings } from '@shared/lib/config/settings'
import { GIB, buildResourceLevels, overCapacityWarning, resolveResourceLevel } from './resource-levels'

const settings = { container: { resourceLimits: { cpu: 2, memory: '4g' } } } as AppSettings
const large = { id: 'large', label: 'Large', cpu: 4, memoryGiB: 8 }

describe('buildResourceLevels', () => {
  it('lists the app-wide limit as the default level, then one level per size', () => {
    expect(buildResourceLevels(settings, [large])).toEqual([
      { id: 'default', label: 'Default', cpu: 2, memory: '4g' },
      { id: 'large', label: 'Large', cpu: 4, memory: '8g' },
    ])
  })

  it('names the default level after the size it equals', () => {
    const medium = { id: 'medium', label: 'Medium', cpu: 2, memoryGiB: 4 }
    expect(buildResourceLevels(settings, [medium, large])[0]).toEqual({ id: 'default', label: 'Default (Medium)', cpu: 2, memory: '4g' })
  })

  it('adds the warning the runtime gives for a size', () => {
    const levels = buildResourceLevels(settings, [large], (size) => (size.id === 'large' ? 'Too large' : undefined))
    expect(levels[1]).toEqual({ id: 'large', label: 'Large', cpu: 4, memory: '8g', warning: 'Too large' })
  })
})

describe('resolveResourceLevel', () => {
  const levels = buildResourceLevels(settings, [large])

  it('finds the level by id', () => {
    expect(resolveResourceLevel(levels, 'large').memory).toBe('8g')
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
