import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { loadNativeCalls, type NativeCalls } from './native-calls'
import { NO_SHORTCUTS, openBeneath, setWalkStepHookForTests, statBeneath, statName, type Beneath, type ProvenShortcuts } from './open-beneath'
import { probeConfinementTier, proveShortcuts } from './tier'

const C = fs.constants
const supported = process.platform === 'linux' || process.platform === 'darwin'

/**
 * A workspace with links planted the way an agent could plant them, and a
 * folder beside it that nothing in the workspace may reach.
 */
function plantWorkspace(): { base: string; root: string; outside: string } {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'beneath-')))
  const root = path.join(base, 'workspace')
  const outside = path.join(base, 'outside')
  fs.mkdirSync(path.join(root, 'real', 'deep', 'er'), { recursive: true })
  fs.mkdirSync(outside)
  fs.writeFileSync(path.join(root, 'real', 'a.txt'), 'inside')
  fs.writeFileSync(path.join(root, 'real', 'deep', 'er', 'b.txt'), 'deep inside')
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'SECRET')
  fs.symlinkSync('real/a.txt', path.join(root, 'file-link-inside'))
  fs.symlinkSync('real', path.join(root, 'folder-link-inside'))
  fs.symlinkSync('../a.txt', path.join(root, 'real', 'deep', 'up-link-inside'))
  fs.symlinkSync('folder-link-inside/deep', path.join(root, 'chained-link-inside'))
  fs.symlinkSync('../outside/secret.txt', path.join(root, 'file-link-out'))
  fs.symlinkSync('../outside', path.join(root, 'folder-link-out'))
  fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(root, 'absolute-link-out'))
  fs.symlinkSync(path.join(root, 'real', 'a.txt'), path.join(root, 'absolute-link-inside'))
  fs.symlinkSync('real/../../outside/secret.txt', path.join(root, 'dotdot-link-out'))
  fs.symlinkSync('loop-b', path.join(root, 'loop-a'))
  fs.symlinkSync('loop-a', path.join(root, 'loop-b'))
  fs.symlinkSync('missing-target', path.join(root, 'dangling-link'))
  return { base, root, outside }
}

describe.skipIf(!supported)('openBeneath', () => {
  let calls: NativeCalls
  let kernelAvailable = false
  let proven: ProvenShortcuts = NO_SHORTCUTS

  beforeAll(async () => {
    const loaded = await loadNativeCalls()
    if (!loaded.ok) throw new Error(`native calls did not load: ${loaded.reason}`)
    calls = loaded.calls
    kernelAvailable = (await probeConfinementTier(calls)).tier === 'kernel'
    proven = await proveShortcuts(calls)
  })

  // Every case on every way a path can be opened here: the kernel call, the walk with the one-call
  // shortcuts this machine has, and the walk with none, which is a kernel that knows no such flag.
  const variants = [
    { name: 'kernel tier', tier: 'kernel', shortcuts: true },
    { name: 'kernel tier, no one-call stat', tier: 'kernel', shortcuts: false },
    { name: 'walk tier', tier: 'walk', shortcuts: true },
    { name: 'walk tier, every folder walked', tier: 'walk', shortcuts: false },
  ] as const

  for (const variant of variants) {
    const { tier } = variant
    const way = (): Beneath => ({ tier, calls, shortcuts: variant.shortcuts ? proven : NO_SHORTCUTS })
    describe(variant.name, () => {
      let space: ReturnType<typeof plantWorkspace>
      let rootFd: number
      let before: number

      const openFdCount = (): number => fs.readdirSync(process.platform === 'linux' ? '/proc/self/fd' : '/dev/fd').length

      beforeEach((context) => {
        if (tier === 'kernel' && !kernelAvailable) context.skip()
        space = plantWorkspace()
        rootFd = fs.openSync(space.root, C.O_RDONLY | C.O_DIRECTORY)
        before = openFdCount()
      })

      afterEach(() => {
        setWalkStepHookForTests(null)
        // Every test closes what it opened: nothing an open made, kept or abandoned on failure is left.
        if (rootFd !== undefined && space) expect(openFdCount()).toBe(before)
        if (rootFd !== undefined) fs.closeSync(rootFd)
        if (space) fs.rmSync(space.base, { recursive: true, force: true })
      })

      const read = async (rel: string): Promise<string> => {
        const fd = await openBeneath(way(), rootFd, rel, C.O_RDONLY | C.O_NONBLOCK)
        try {
          return fs.readFileSync(fd, 'utf8')
        } finally {
          fs.closeSync(fd)
        }
      }
      const refusal = async (rel: string, flags = C.O_RDONLY | C.O_NONBLOCK): Promise<string> => {
        try {
          fs.closeSync(await openBeneath(way(), rootFd, rel, flags))
        } catch (error) {
          return (error as NodeJS.ErrnoException).code ?? 'no code'
        }
        return 'opened'
      }

      it('opens a plain file, at any depth', async () => {
        expect(await read('real/a.txt')).toBe('inside')
        expect(await read('real/deep/er/b.txt')).toBe('deep inside')
      })

      it('opens the root itself and a folder', async () => {
        for (const rel of ['', 'real', 'real/deep']) {
          const fd = await openBeneath(way(), rootFd, rel, C.O_RDONLY | C.O_DIRECTORY)
          expect(fs.fstatSync(fd).isDirectory()).toBe(true)
          fs.closeSync(fd)
        }
      })

      it('follows a link that stays inside the workspace', async () => {
        expect(await read('file-link-inside')).toBe('inside')
        expect(await read('folder-link-inside/a.txt')).toBe('inside')
        expect(await read('real/deep/up-link-inside')).toBe('inside')
        expect(await read('chained-link-inside/er/b.txt')).toBe('deep inside')
      })

      it('refuses a link that leads out, as EXDEV on every platform', async () => {
        expect(await refusal('file-link-out')).toBe('EXDEV')
        expect(await refusal('folder-link-out/secret.txt')).toBe('EXDEV')
        expect(await refusal('folder-link-out', C.O_RDONLY | C.O_DIRECTORY)).toBe('EXDEV')
        expect(await refusal('absolute-link-out')).toBe('EXDEV')
        expect(await refusal('dotdot-link-out')).toBe('EXDEV')
      })

      it('refuses an absolute link even when it points inside', async () => {
        expect(await refusal('absolute-link-inside')).toBe('EXDEV')
      })

      it('refuses a path that is absolute or climbs out by itself', async () => {
        expect(await refusal('/etc/hosts')).toBe('EXDEV')
        expect(await refusal('../outside/secret.txt')).toBe('EXDEV')
        expect(await refusal('real/../../outside/secret.txt')).toBe('EXDEV')
      })

      it('reports a missing file as ENOENT, not as a refusal', async () => {
        expect(await refusal('real/missing.txt')).toBe('ENOENT')
        expect(await refusal('missing-folder/a.txt')).toBe('ENOENT')
        expect(await refusal('dangling-link')).toBe('ENOENT')
        // Below a folder that leads out, the refusal comes first: nothing outside is looked at.
        expect(await refusal('folder-link-out/missing.txt')).toBe('EXDEV')
      })

      it('reports a file where a folder should be as ENOTDIR', async () => {
        expect(await refusal('real/a.txt/below')).toBe('ENOTDIR')
      })

      it('reports a link loop as ELOOP', async () => {
        expect(await refusal('loop-a')).toBe('ELOOP')
      })

      it('creates a file inside, with the mode asked for', async () => {
        const fd = await openBeneath(way(), rootFd, 'real/new.txt', C.O_WRONLY | C.O_CREAT | C.O_EXCL, 0o640)
        fs.writeSync(fd, 'made')
        expect(fs.fstatSync(fd).mode & 0o777).toBe(0o640 & ~process.umask())
        fs.closeSync(fd)
        expect(fs.readFileSync(path.join(space.root, 'real', 'new.txt'), 'utf8')).toBe('made')
      })

      it('refuses to create below a folder that leads out', async () => {
        expect(await refusal('folder-link-out/planted.txt', C.O_WRONLY | C.O_CREAT | C.O_EXCL)).toBe('EXDEV')
        expect(fs.readdirSync(space.outside)).toEqual(['secret.txt'])
      })

      it('stats what a path is, following links that stay inside', async () => {
        const stat = (rel: string) => statBeneath(way(), rootFd, rel)
        expect(await stat('real/a.txt')).toMatchObject({ kind: 'file', size: 6 })
        expect(await stat('real/deep/er/b.txt')).toMatchObject({ kind: 'file', size: 11 })
        expect(await stat('')).toMatchObject({ kind: 'directory' })
        expect(await stat('real')).toMatchObject({ kind: 'directory' })
        expect(await stat('file-link-inside')).toMatchObject({ kind: 'file', size: 6 })
        expect(await stat('folder-link-inside')).toMatchObject({ kind: 'directory' })
        expect(await stat('chained-link-inside/er/b.txt')).toMatchObject({ kind: 'file', size: 11 })
        const node = fs.statSync(path.join(space.root, 'real', 'a.txt'))
        expect(await stat('real/a.txt')).toMatchObject({ mode: node.mode & 0o777, uid: node.uid, gid: node.gid })
        expect((await stat('real/a.txt')).mtimeMs).toBeCloseTo(node.mtimeMs, 0)
      })

      it('refuses to stat through a link that leads out, and tells missing from refused', async () => {
        const code = (rel: string) => statBeneath(way(), rootFd, rel).then(() => 'answered', (error: NodeJS.ErrnoException) => error.code)
        expect(await code('file-link-out')).toBe('EXDEV')
        expect(await code('folder-link-out')).toBe('EXDEV')
        expect(await code('folder-link-out/secret.txt')).toBe('EXDEV')
        expect(await code('absolute-link-out')).toBe('EXDEV')
        expect(await code('absolute-link-inside')).toBe('EXDEV')
        expect(await code('dotdot-link-out')).toBe('EXDEV')
        expect(await code('../outside/secret.txt')).toBe('EXDEV')
        expect(await code('/etc/hosts')).toBe('EXDEV')
        expect(await code('real/missing.txt')).toBe('ENOENT')
        expect(await code('dangling-link')).toBe('ENOENT')
        expect(await code('loop-a')).toBe('ELOOP')
        expect(await code('real/a.txt/below')).toBe('ENOTDIR')
      })

      it('stats a file it may not read, and a named pipe, without opening either', async () => {
        if (process.getuid?.() === 0) return
        fs.writeFileSync(path.join(space.root, 'real', 'locked.txt'), 'secret', { mode: 0o000 })
        expect(await statBeneath(way(), rootFd, 'real/locked.txt')).toMatchObject({ kind: 'file', size: 6, mode: 0 })
        const { execFileSync } = await import('child_process')
        execFileSync('mkfifo', [path.join(space.root, 'pipe')])
        expect(await statBeneath(way(), rootFd, 'pipe')).toMatchObject({ kind: 'other' })
      })

      it('looks at one name in a held folder without following it', async () => {
        expect(await statName(calls, rootFd, 'real')).toMatchObject({ kind: 'directory' })
        expect(await statName(calls, rootFd, 'file-link-inside')).toMatchObject({ kind: 'link' })
        expect(await statName(calls, rootFd, 'file-link-out')).toMatchObject({ kind: 'link' })
        expect(await statName(calls, rootFd, 'dangling-link')).toMatchObject({ kind: 'link' })
        await expect(statName(calls, rootFd, 'missing')).rejects.toMatchObject({ code: 'ENOENT' })
        await expect(statName(calls, rootFd, 'real/a.txt')).rejects.toMatchObject({ code: 'EINVAL' })
      })

      it('does not hang on a named pipe', async () => {
        const fifo = path.join(space.root, 'pipe')
        const { execFileSync } = await import('child_process')
        execFileSync('mkfifo', [fifo])
        const fd = await openBeneath(way(), rootFd, 'pipe', C.O_RDONLY | C.O_NONBLOCK)
        expect(fs.fstatSync(fd).isFIFO()).toBe(true)
        fs.closeSync(fd)
      })

      it('survives more calls at once than the native queue takes', async () => {
        const results = await Promise.all(
          Array.from({ length: 2000 }, (_, i) => (i % 2 === 0 ? read('real/a.txt') : refusal('file-link-out'))),
        )
        expect(results.filter((result) => result === 'inside')).toHaveLength(1000)
        expect(results.filter((result) => result === 'EXDEV')).toHaveLength(1000)
      })

      it('never lands outside while folders are being moved around inside the workspace', async () => {
        // The known way to beat a "stay beneath" lookup: a path that climbs with `..`, and a folder on
        // it moved up the tree while the lookup is in flight, so the climb starts higher than it was
        // checked for. `real/deep/er/../../outside/secret.txt` is `real/outside/secret.txt` (missing)
        // while `er` is where it started, and the secret itself once `er` sits in the root. The
        // opens run on worker threads; this thread moves `er` back and forth under them.
        const climbing = 'real/deep/er/../../outside/secret.txt'
        const home = path.join(space.root, 'real', 'deep', 'er')
        const away = path.join(space.root, 'er')
        const outcomes = new Set<string>()
        const deadline = Date.now() + 400
        while (Date.now() < deadline) {
          const opens = Array.from({ length: 48 }, () => read(climbing).catch((error: NodeJS.ErrnoException) => error.code ?? 'no code'))
          let settled = false
          const all = Promise.all(opens).finally(() => {
            settled = true
          })
          for (let moves = 0; !settled && moves < 400; moves++) {
            fs.renameSync(home, away)
            fs.renameSync(away, home)
            if (moves % 8 === 7) await new Promise((resolve) => setImmediate(resolve))
          }
          for (const outcome of await all) outcomes.add(outcome)
        }
        expect([...outcomes]).not.toContain('SECRET')
        for (const outcome of outcomes) expect(['ENOENT', 'EXDEV', 'ENOTDIR', 'EAGAIN']).toContain(outcome)
      })

      it('lands inside or is refused when a folder is swapped for a link out mid-open', async () => {
        // The swap the agent can make while the host works: `real` moved aside, a link out put in its place.
        let swapped = false
        setWalkStepHookForTests(() => {
          if (swapped) return
          swapped = true
          fs.renameSync(path.join(space.root, 'real'), path.join(space.root, 'moved'))
          fs.symlinkSync('../outside', path.join(space.root, 'real'))
        })
        if (tier === 'kernel') {
          // The kernel tier takes no steps of its own; swap first, then open.
          fs.renameSync(path.join(space.root, 'real'), path.join(space.root, 'moved'))
          fs.symlinkSync('../outside', path.join(space.root, 'real'))
        }
        fs.writeFileSync(path.join(space.outside, 'a.txt'), 'OUTSIDE')
        const result = await read('real/a.txt').catch((error: NodeJS.ErrnoException) => error.code)
        expect(['inside', 'EXDEV']).toContain(result)
      })
    })
  }

  describe('walk tier only', () => {
    let space: ReturnType<typeof plantWorkspace>
    let rootFd: number

    beforeEach(() => {
      space = plantWorkspace()
      rootFd = fs.openSync(space.root, C.O_RDONLY | C.O_DIRECTORY)
    })
    afterEach(() => {
      fs.closeSync(rootFd)
      fs.rmSync(space.base, { recursive: true, force: true })
    })

    it('follows at most 40 links, then reports a loop', async () => {
      for (let i = 0; i < 45; i++) fs.symlinkSync(i === 44 ? 'real/a.txt' : `hop-${i + 1}`, path.join(space.root, `hop-${i}`))
      const open = (rel: string) => openBeneath({ tier: 'walk', calls, shortcuts: proven }, rootFd, rel, C.O_RDONLY | C.O_NONBLOCK)
      await expect(open('hop-0')).rejects.toMatchObject({ code: 'ELOOP' })
      const fd = await open('hop-10')
      fs.closeSync(fd)
    })

    it('opens a path with no links in one call where the platform has a call for it', async () => {
      const seen: string[] = []
      calls.observe((name) => seen.push(name))
      try {
        fs.closeSync(await openBeneath({ tier: 'walk', calls, shortcuts: proven }, rootFd, 'real/deep/er/b.txt', C.O_RDONLY | C.O_NONBLOCK))
      } finally {
        calls.observe(null)
      }
      if (process.platform === 'darwin') expect(seen).toEqual(['openat'])
      else expect(seen).toEqual(['openat', 'openat', 'openat', 'openat'])
    })

    it('opens it one folder at a time where no one-call flag is proven', async () => {
      const seen: string[] = []
      calls.observe((name) => seen.push(name))
      try {
        fs.closeSync(await openBeneath({ tier: 'walk', calls }, rootFd, 'real/deep/er/b.txt', C.O_RDONLY | C.O_NONBLOCK))
        fs.closeSync(await openBeneath({ tier: 'walk', calls, shortcuts: NO_SHORTCUTS }, rootFd, 'real/deep/er/b.txt', C.O_RDONLY | C.O_NONBLOCK))
      } finally {
        calls.observe(null)
      }
      // Leaving the shortcuts out is the same as having none: the safe way is the default.
      expect(seen).toEqual(Array.from({ length: 8 }, () => 'openat'))
    })
  })
})
