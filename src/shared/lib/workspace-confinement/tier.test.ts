import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { NativeCalls } from './native-calls'
import { loadNativeCalls, nameOfErrno, NativeCallError } from './native-calls'
import { NO_SHORTCUTS } from './open-beneath'
import {
  forceWorkspaceConfinementTierForTests,
  probeConfinementTier,
  proveShortcuts,
  proveWindowsCalls,
  resetWorkspaceConfinementForTests,
  resolveConfinement,
  workspaceConfinement,
} from './tier'

const supported = process.platform === 'linux' || process.platform === 'darwin'

/** Native calls whose kernel open answers a climb out of the folder (`..`) as given. */
function callsAnswering(climb: 'refuses' | 'opens' | string): NativeCalls {
  return {
    platform: 'linux',
    openBeneathKernel: vi.fn(async (_fd: number, rel: string) => {
      if (rel !== '..') return 99
      if (climb === 'opens') return 99
      throw new NativeCallError('openat2', climb === 'refuses' ? 'EXDEV' : climb, 0)
    }),
    close: vi.fn(async () => {}),
  } as unknown as NativeCalls
}

describe('choosing a confinement tier', () => {
  afterEach(() => {
    resetWorkspaceConfinementForTests()
  })

  it('is kernel when the kernel refuses a climb out of the folder', async () => {
    expect((await probeConfinementTier(callsAnswering('refuses'))).tier).toBe('kernel')
  })

  it('is walk when the call is missing, blocked or unknown to this kernel', async () => {
    for (const code of ['ENOSYS', 'EPERM', 'EINVAL']) {
      const probed = await probeConfinementTier(callsAnswering(code))
      expect(probed.tier).toBe('walk')
      expect(probed.reason).toContain(code)
    }
  })

  it('is walk when the kernel ignores the flag and opens the climb', async () => {
    // An older kernel that does not know the flag may ignore it: an open that succeeds proves nothing.
    expect((await probeConfinementTier(callsAnswering('opens'))).tier).toBe('walk')
  })

  it('is walk, not a crash and not unprotected, when there is no folder to probe with', async () => {
    const probed = await probeConfinementTier(callsAnswering('refuses'), '/no/such/folder/anywhere')
    expect(probed.tier).toBe('walk')
    expect(probed.reason).toContain('no folder to probe')
  })

  describe('one-call shortcuts', () => {
    it.skipIf(process.platform !== 'darwin')('are proven on this Mac', async () => {
      const loaded = await loadNativeCalls()
      if (!loaded.ok) throw new Error(loaded.reason)
      expect(await proveShortcuts(loaded.calls)).toEqual({ openRefusingLinks: true, statRefusingLinks: true, statBeneath: true })
    })

    it('are none on Linux, which has no such flags', async () => {
      expect(await proveShortcuts({ platform: 'linux' } as NativeCalls)).toEqual(NO_SHORTCUTS)
    })

    it.skipIf(process.platform !== 'darwin')('are not trusted from a kernel that ignores the flag and follows the link', async () => {
      // An older kernel that does not know a flag may ignore it. Here every call has its confining flag
      // taken off before it reaches the real kernel, which then follows the link as an old one would.
      const loaded = await loadNativeCalls()
      if (!loaded.ok) throw new Error(loaded.reason)
      const real = loaded.calls
      const ignoring = {
        ...real,
        openAt: (dirFd: number, path: string, flags: number, mode?: number) => real.openAt(dirFd, path, flags & ~real.O_NOFOLLOW_ANY!, mode, null),
        statAt: (dirFd: number, path: string) => real.statAt!(dirFd, path === '../' ? '.' : path, 0),
      } as NativeCalls
      expect(await proveShortcuts(ignoring)).toEqual(NO_SHORTCUTS)
    })

    it.skipIf(process.platform !== 'darwin')('are not trusted from a kernel that rejects the flag outright', async () => {
      const loaded = await loadNativeCalls()
      if (!loaded.ok) throw new Error(loaded.reason)
      const rejecting = {
        ...loaded.calls,
        openAt: async () => Promise.reject(new NativeCallError('openat', 'EINVAL', 22)),
        statAt: async () => Promise.reject(new NativeCallError('fstatat', 'EINVAL', 22)),
      } as unknown as NativeCalls
      expect(await proveShortcuts(rejecting)).toEqual(NO_SHORTCUTS)
    })

    it.skipIf(process.platform !== 'darwin')('are none when there is nowhere to make the probe folder', async () => {
      const loaded = await loadNativeCalls()
      if (!loaded.ok) throw new Error(loaded.reason)
      expect(await proveShortcuts(loaded.calls, '/no/such/folder/anywhere')).toEqual(NO_SHORTCUTS)
    })

    it.skipIf(process.platform !== 'darwin')('leave nothing behind', async () => {
      const loaded = await loadNativeCalls()
      if (!loaded.ok) throw new Error(loaded.reason)
      const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-parent-'))
      try {
        await proveShortcuts(loaded.calls, parent)
        expect(fs.readdirSync(parent)).toEqual([])
      } finally {
        fs.rmSync(parent, { recursive: true, force: true })
      }
    })

    it.skipIf(!supported)('can be dropped for a test, which is a kernel that knows none of them', async () => {
      forceWorkspaceConfinementTierForTests('walk', { withoutShortcuts: true })
      expect(await workspaceConfinement()).toMatchObject({ tier: 'walk', shortcuts: NO_SHORTCUTS })
      forceWorkspaceConfinementTierForTests(null)
      const state = await workspaceConfinement()
      if (state.calls && process.platform === 'darwin') expect(state.shortcuts.openRefusingLinks).toBe(true)
    })
  })

  it('is path when the native calls cannot load, and says why', async () => {
    const report = vi.fn()
    const state = await resolveConfinement({ load: async () => ({ ok: false, reason: 'koffi has no build for this platform' }), report })
    expect(state.tier).toBe('path')
    expect(state.calls).toBeNull()
    expect(report).toHaveBeenCalledOnce()
    expect(report.mock.calls[0]![0]).toMatchObject({ tier: 'path', reason: 'koffi has no build for this platform' })
  })

  it('reports a walk tier, and does not report the kernel tier', async () => {
    const report = vi.fn()
    await resolveConfinement({ load: async () => ({ ok: true, calls: callsAnswering('ENOSYS') }), report })
    expect(report).toHaveBeenCalledOnce()
    report.mockClear()
    await resolveConfinement({ load: async () => ({ ok: true, calls: callsAnswering('refuses') }), report })
    expect(report).not.toHaveBeenCalled()
  })

  it.skipIf(!supported)('names a "try again" answer EAGAIN, the name the retry looks for', async () => {
    const loaded = await loadNativeCalls()
    if (!loaded.ok) throw new Error(loaded.reason)
    // A read from a pipe with nothing in it is the plainest way to get that answer from the kernel.
    const { execFileSync } = await import('child_process')
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eagain-'))
    try {
      execFileSync('mkfifo', [path.join(dir, 'pipe')])
      const folder = fs.openSync(dir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY)
      const writer = fs.openSync(path.join(dir, 'pipe'), fs.constants.O_RDWR | fs.constants.O_NONBLOCK)
      const fd = await loaded.calls.openAt(folder, 'pipe', fs.constants.O_RDONLY | fs.constants.O_NONBLOCK)
      try {
        expect(() => fs.readSync(fd, Buffer.alloc(1))).toThrow(expect.objectContaining({ code: 'EAGAIN' }))
        expect(nameOfErrno(os.constants.errno.EAGAIN)).toBe('EAGAIN')
      } finally {
        fs.closeSync(fd)
        fs.closeSync(writer)
        fs.closeSync(folder)
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it.skipIf(!supported)('is decided once per process', async () => {
    expect(await workspaceConfinement()).toBe(await workspaceConfinement())
  })

  it.skipIf(!supported)('can be forced down for a test, never up past what the machine has', async () => {
    forceWorkspaceConfinementTierForTests('walk')
    expect((await workspaceConfinement()).tier).toBe('walk')
    forceWorkspaceConfinementTierForTests('path')
    expect(await workspaceConfinement()).toMatchObject({ tier: 'path', calls: null })
  })

  // A build that cannot reach the kernel call would ship unprotected and work: this is what notices.
  it.skipIf(!supported)('is kernel on this machine', async () => {
    const [major, minor] = os.release().split('.').map(Number) as [number, number]
    // Darwin 24.4 is macOS 15.4, the first with the flag; Linux 5.6 the first with openat2.
    const expected = process.platform === 'darwin' ? major > 24 || (major === 24 && minor >= 4) : major > 5 || (major === 5 && minor >= 6)
    const state = await workspaceConfinement()
    expect(state.tier, state.reason).toBe(expected ? 'kernel' : 'walk')
  })
})

it('releases the probe file even if the test write and scratch cleanup fail', async () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'windows-probe-parent-'))
  let staged: number | undefined
  const calls = {
    openAt: vi.fn()
      .mockRejectedValueOnce(new NativeCallError('openat', 'ELOOP', 0))
      .mockImplementationOnce(() => fs.openSync(scratch, 'r'))
      .mockImplementationOnce(() => {
        // An ordinary read-only descriptor makes the probe's write fail.
        staged = fs.openSync(path.join(scratch, 'probe-file'), 'r')
        return staged
      }),
  }
  fs.writeFileSync(path.join(scratch, 'probe-file'), '')
  const remove = vi.spyOn(fs.promises, 'rm').mockRejectedValueOnce(new Error('busy'))
  try {
    const reason = await proveWindowsCalls(calls as unknown as NativeCalls, scratch)
    expect(reason).toBeTruthy()
    expect(remove).toHaveBeenCalledOnce()
    expect(staged).toBeTypeOf('number')
    expect(() => fs.fstatSync(staged!)).toThrow(expect.objectContaining({ code: 'EBADF' }))
  } finally {
    remove.mockRestore()
    fs.rmSync(scratch, { recursive: true, force: true })
  }
})
