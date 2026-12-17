import koffi from 'koffi'
import { beforeEach, expect, it, vi } from 'vitest'
import type { NativeCalls } from './native-calls'
import { DARWIN_STAT_AT } from './native-calls'
import { NO_SHORTCUTS, statBeneath } from './open-beneath'
import { bindWindows } from './native-calls-windows'

// Exercise the real encoder and memory allocation with stand-ins for the DLLs.
const mocks = vi.hoisted(() => ({
  query: vi.fn(),
  volume: vi.fn(),
  rename: vi.fn(),
  open: vi.fn(),
  free: vi.fn(),
  close: vi.fn(),
  path: vi.fn(),
}))

vi.mock('koffi', async (original) => {
  const { default: koffi } = await original<typeof import('koffi')>()
  const functions = new Map([
    ['NtQueryInformationByName', mocks.query],
    ['NtQueryVolumeInformationFile', mocks.volume],
    ['NtCreateFile', mocks.open],
    ['NtSetInformationFile', mocks.rename],
    ['NtClose', mocks.close],
    ['GetFinalPathNameByHandleW', mocks.path],
  ])
  return {
    default: {
      ...koffi,
      view: () => { throw new Error('Electron forbids external buffers') },
      free: (pointer: bigint) => {
        mocks.free()
        koffi.free(pointer)
      },
      load: () => ({
        func(signature: string) {
          const name = signature.split(' ')[1]!.split('(')[0]!
          if (name === 'uv_get_osfhandle') return () => 123
          return { async: functions.get(name) }
        },
      }),
    },
  }
})

let calls: NativeCalls
beforeEach(async () => {
  vi.resetAllMocks()
  const loaded = await bindWindows()
  if (!loaded.ok) throw new Error(loaded.reason)
  calls = loaded.calls
})

it('reads ordinary metadata with one file query and requests the volume for file identity', async () => {
  mocks.query.mockImplementation((_attributes, _status, info, _length, _class, done) => {
    info.writeBigUInt64LE(1234n, 0)
    info.writeBigInt64LE(42n, 48)
    done(null, 0)
  })
  mocks.volume.mockImplementation((_folder, _status, volume, _length, _class, done) => {
    volume.writeUInt32LE(5678, 8)
    done(null, 0)
  })
  const beneath = { tier: 'walk' as const, calls, shortcuts: { ...NO_SHORTCUTS, statRefusingLinks: true } }
  expect(await statBeneath(beneath, 1, 'notes')).toMatchObject({ kind: 'file', size: 42 })
  expect(mocks.query).toHaveBeenCalledOnce()
  expect(mocks.volume).not.toHaveBeenCalled()
  expect(await calls.statAt!(1, 'notes', DARWIN_STAT_AT.NO_FOLLOW)).toMatchObject({ ino: 1234, dev: 5678 })
  expect(mocks.volume).toHaveBeenCalledOnce()
})

it('owns the metadata arguments until both workers return, even when one query fails', async () => {
  let finish!: (err: null, status: number) => void
  mocks.query.mockImplementation((attributes, ...args) => {
    const base = koffi.address(attributes)
    expect(koffi.decode(attributes, 8, 'uint64')).toBe(123)
    expect(BigInt(koffi.decode(attributes, 16, 'uint64'))).toBe(base + 48n)
    expect(BigInt(koffi.decode(attributes, 56, 'uint64'))).toBe(base + 64n)
    expect(koffi.decode(attributes, 64, 'char16_t', -1)).toBe('notes')
    finish = args.at(-1)
  })
  mocks.volume.mockImplementation((...args) => args.at(-1)(null, -1))
  const result = calls.statAt!(1, 'notes', DARWIN_STAT_AT.NO_FOLLOW).catch(error => error)
  await new Promise(resolve => setImmediate(resolve))
  expect(mocks.volume).toHaveBeenCalledOnce()
  expect(mocks.free).not.toHaveBeenCalled()
  finish(null, 0)
  expect(await result).toMatchObject({ syscall: 'NtQueryVolumeInformationFile' })
  expect(mocks.free).toHaveBeenCalledOnce()
})

it('retries a sharing violation while retaining the handle to the staged file', async () => {
  mocks.open.mockImplementation((...args) => {
    args[0].writeBigUInt64LE(42n)
    args.at(-1)(null, 0)
  })
  mocks.rename.mockImplementationOnce((...args) => args.at(-1)(null, 0xc0000043 | 0))
    .mockImplementationOnce((...args) => args.at(-1)(null, 0))
  mocks.close.mockImplementation((...args) => args.at(-1)(null, 0))
  await calls.renameAt(1, 'staged', 1, 'notes')
  expect(mocks.open).toHaveBeenCalledOnce()
  expect(mocks.rename.mock.calls.map(args => args[0])).toEqual([42n, 42n])
  expect(mocks.close).toHaveBeenCalledOnce()
})

it('distinguishes the NTFS deletion directory from live folders of the same name', async () => {
  const answerPath = (value: string) => mocks.path.mockImplementationOnce((_handle, buffer, _size, _flags, done) => {
    buffer.write(value, 'utf16le')
    done(null, value.length)
  })
  answerPath(String.raw`\\?\C:\workspace\$Extend\$Deleted\notes`)
  expect(await calls.pathOf(1)).toBe(String.raw`C:\workspace\$Extend\$Deleted\notes`)
  answerPath(String.raw`\\?\C:\$Extend\$Deleted\notes`)
  await expect(calls.pathOf(1)).rejects.toMatchObject({ code: 'ENOENT' })
})
