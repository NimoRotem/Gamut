import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { loadNativeCalls, type NativeCalls } from './native-calls'
import { heldRootCountForTests, releaseAllHeldRootsForTests, releaseHeldRoot, withHeldRoot } from './held-roots'

const supported = process.platform === 'linux' || process.platform === 'darwin'
const absent = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT'
const openFdCount = (): number => fs.readdirSync(process.platform === 'linux' ? '/proc/self/fd' : '/dev/fd').length

describe.skipIf(!supported)('held workspace roots', () => {
  let base: string
  let root: string
  let calls: NativeCalls

  beforeAll(async () => {
    const loaded = await loadNativeCalls()
    if (!loaded.ok) throw new Error(loaded.reason)
    calls = loaded.calls
  })

  beforeEach(() => {
    releaseAllHeldRootsForTests()
    base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'held-roots-')))
    root = path.join(base, 'workspace')
    fs.mkdirSync(root)
    fs.writeFileSync(path.join(root, 'a.txt'), 'first')
  })

  afterEach(() => {
    releaseAllHeldRootsForTests()
    fs.rmSync(base, { recursive: true, force: true })
  })

  /** Read `a.txt` through the held root the way an operation does: by a name under the descriptor, never by path. */
  const readThrough = (dir: string) =>
    withHeldRoot(
      dir,
      async ({ fd }) => {
        const file = await calls.openAt(fd, 'a.txt', fs.constants.O_RDONLY)
        try {
          return fs.readFileSync(file, 'utf8')
        } finally {
          fs.closeSync(file)
        }
      },
      () => 'no root',
      absent,
    )

  it('opens a root once and keeps it', async () => {
    const before = openFdCount()
    const seen: number[] = []
    for (let i = 0; i < 5; i++) await withHeldRoot(root, async ({ fd }) => void seen.push(fd), () => undefined, absent)
    expect(new Set(seen).size).toBe(1)
    expect(openFdCount()).toBe(before + 1)
    expect(heldRootCountForTests()).toBe(1)
  })

  it('answers "missing" for a root that does not exist, and holds nothing', async () => {
    const before = openFdCount()
    expect(await readThrough(path.join(base, 'never-made'))).toBe('no root')
    fs.writeFileSync(path.join(base, 'a-file'), '')
    expect(await readThrough(path.join(base, 'a-file'))).toBe('no root')
    expect(openFdCount()).toBe(before)
  })

  it('opens the root one time when many operations start together', async () => {
    const before = openFdCount()
    const fds = await Promise.all(Array.from({ length: 50 }, () => withHeldRoot(root, async ({ fd }) => fd, () => -1, absent)))
    expect(new Set(fds).size).toBe(1)
    expect(openFdCount()).toBe(before + 1)
  })

  it('picks up a workspace that was deleted and made again', async () => {
    expect(await readThrough(root)).toBe('first')
    fs.rmSync(root, { recursive: true })
    fs.mkdirSync(root)
    fs.writeFileSync(path.join(root, 'a.txt'), 'second')
    expect(await readThrough(root)).toBe('second')
    expect(heldRootCountForTests()).toBe(1)
  })

  it('lets a missing file in a live workspace be missing, without opening the root again', async () => {
    const seen: number[] = []
    for (let i = 0; i < 3; i++) {
      await expect(
        withHeldRoot(root, async ({ fd }) => (seen.push(fd), calls.openAt(fd, 'missing.txt', fs.constants.O_RDONLY)), () => -1, absent),
      ).rejects.toMatchObject({ code: 'ENOENT' })
    }
    expect(new Set(seen).size).toBe(1)
  })

  it('answers "missing" once a held workspace is deleted and not made again', async () => {
    expect(await readThrough(root)).toBe('first')
    fs.rmSync(root, { recursive: true })
    expect(await readThrough(root)).toBe('no root')
  })

  it('does not close a root that an operation is still using', async () => {
    let release!: () => void
    const waiting = new Promise<void>((resolve) => (release = resolve))
    let started!: (fd: number) => void
    const starting = new Promise<number>((resolve) => (started = resolve))
    const running = withHeldRoot(
      root,
      async ({ fd }) => {
        started(fd)
        await waiting
        // Still the same open folder: closing it under us would make this fail, or worse, read another file.
        return fs.fstatSync(fd).isDirectory()
      },
      () => false,
      absent,
    )
    const fdInUse = await starting
    releaseHeldRoot(root)
    expect(heldRootCountForTests()).toBe(0)
    expect(() => fs.fstatSync(fdInUse)).not.toThrow()
    release()
    expect(await running).toBe(true)
    await vi.waitFor(() => expect(() => fs.fstatSync(fdInUse)).toThrow())
  })

  it('closes a released root, and opens it again when next used', async () => {
    const before = openFdCount()
    await readThrough(root)
    releaseHeldRoot(root)
    // The close is handed to a worker thread; it lands shortly after, not at once.
    await vi.waitFor(() => expect(openFdCount()).toBe(before))
    expect(await readThrough(root)).toBe('first')
  })

  it('keeps at most 256 idle roots open', async () => {
    const before = openFdCount()
    for (let i = 0; i < 300; i++) {
      const dir = path.join(base, `ws-${i}`)
      fs.mkdirSync(dir)
      await withHeldRoot(dir, async () => undefined, () => undefined, absent)
    }
    expect(heldRootCountForTests()).toBe(256)
    await vi.waitFor(() => expect(openFdCount()).toBe(before + 256))
  })

  it('remembers the root\'s real location', async () => {
    let asked = 0
    const locate = async () => (asked++, root)
    for (let i = 0; i < 3; i++) {
      expect(await withHeldRoot(root, (held) => held.realPath(locate), () => '', absent)).toBe(root)
    }
    expect(asked).toBe(1)
  })
})
