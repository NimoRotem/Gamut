import { describe, expect, it } from 'vitest'
import { settleAll } from './settle-all'

const later = <T>(ms: number, value: T, fail = false): Promise<T> =>
  new Promise((resolve, reject) => setTimeout(() => (fail ? reject(new Error(String(value))) : resolve(value)), ms))

describe('settleAll', () => {
  it('answers with every result, in the order given', async () => {
    expect(await settleAll([later(20, 'a'), later(1, 'b'), Promise.resolve('c')])).toEqual(['a', 'b', 'c'])
    expect(await settleAll([])).toEqual([])
  })

  it('fails only once everything has finished, with the first failure there was', async () => {
    let slowDone = false
    const slow = later(60, 'slow').then((value) => {
      slowDone = true
      return value
    })
    await expect(settleAll([slow, later(30, 'second', true), later(5, 'first', true)])).rejects.toThrow('first')
    expect(slowDone).toBe(true)
  })
})
