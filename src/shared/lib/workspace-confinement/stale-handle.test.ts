import os from 'os'
import { describe, expect, it, vi } from 'vitest'
import { NativeCallError } from './native-calls'
import { isStaleHandle, onceMoreIfStale } from './stale-handle'

const ESTALE = os.constants.errno.ESTALE

/** ESTALE as Node's own calls report it: no name, only the number. Taken from a cloud host's log. */
function staleFromNode(): Error {
  return Object.assign(new Error(`Unknown system error -${ESTALE}: Unknown system error -${ESTALE}, fstat`), {
    errno: -ESTALE,
    code: `Unknown system error -${ESTALE}`,
    syscall: 'fstat',
  })
}

describe('isStaleHandle', () => {
  it('knows ESTALE from a native call and from Node, and nothing else', () => {
    expect(isStaleHandle(new NativeCallError('openat2', 'ESTALE', ESTALE))).toBe(true)
    expect(isStaleHandle(staleFromNode())).toBe(true)
    expect(isStaleHandle(new NativeCallError('openat2', 'ENOENT', os.constants.errno.ENOENT))).toBe(false)
    expect(isStaleHandle(Object.assign(new Error('EIO'), { code: 'EIO', errno: -os.constants.errno.EIO }))).toBe(false)
    expect(isStaleHandle(new Error('plain'))).toBe(false)
    expect(isStaleHandle('ESTALE')).toBe(false)
  })
})

describe('onceMoreIfStale', () => {
  it('runs once when nothing is stale', async () => {
    const run = vi.fn(async () => 'answer')
    expect(await onceMoreIfStale(run)).toBe('answer')
    expect(run).toHaveBeenCalledTimes(1)
  })

  it('runs once more after ESTALE, and answers with the second run', async () => {
    const run = vi.fn<() => Promise<string>>().mockRejectedValueOnce(staleFromNode()).mockResolvedValueOnce('answer')
    expect(await onceMoreIfStale(run)).toBe('answer')
    expect(run).toHaveBeenCalledTimes(2)
  })

  it('throws an ESTALE that happens twice: storage that stays stale is a failure, not something to wait out', async () => {
    const run = vi.fn<() => Promise<string>>().mockRejectedValue(new NativeCallError('openat2', 'ESTALE', ESTALE))
    await expect(onceMoreIfStale(run)).rejects.toMatchObject({ code: 'ESTALE' })
    expect(run).toHaveBeenCalledTimes(2)
  })

  it('does not run again for any other failure', async () => {
    const run = vi.fn<() => Promise<string>>().mockRejectedValue(new NativeCallError('openat2', 'EIO', os.constants.errno.EIO))
    await expect(onceMoreIfStale(run)).rejects.toMatchObject({ code: 'EIO' })
    expect(run).toHaveBeenCalledTimes(1)
  })

  it('does not run again once the caller says a second run would repeat work', async () => {
    const run = vi.fn<() => Promise<string>>().mockRejectedValue(staleFromNode())
    await expect(onceMoreIfStale(run, () => false)).rejects.toMatchObject({ errno: -ESTALE })
    expect(run).toHaveBeenCalledTimes(1)
  })
})
