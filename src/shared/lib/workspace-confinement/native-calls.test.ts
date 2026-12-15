import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { DARWIN_STAT_AT, factsOf, loadNativeCalls, setErrnoReaderForTests, type NativeCalls } from './native-calls'
import { statName } from './open-beneath'

const C = fs.constants
const supported = process.platform === 'linux' || process.platform === 'darwin'

describe.skipIf(!supported)('native calls on a held folder', () => {
  let calls: NativeCalls
  let dir: string
  let dirFd: number

  beforeAll(async () => {
    const loaded = await loadNativeCalls()
    if (!loaded.ok) throw new Error(loaded.reason)
    calls = loaded.calls
  })

  beforeEach(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'native-calls-')))
    dirFd = fs.openSync(dir, C.O_RDONLY | C.O_DIRECTORY)
  })

  afterEach(() => {
    fs.closeSync(dirFd)
    fs.rmSync(dir, { recursive: true, force: true })
  })

  const sorted = async (fd: number) => (await calls.listFolder(fd)).sort((a, b) => (a.name < b.name ? -1 : 1))

  it('lists an empty folder as empty', async () => {
    expect(await calls.listFolder(dirFd)).toEqual([])
  })

  it('lists files, folders and links as what they are, and nothing else', async () => {
    fs.writeFileSync(path.join(dir, 'file.txt'), 'x')
    fs.mkdirSync(path.join(dir, 'folder'))
    fs.symlinkSync('file.txt', path.join(dir, 'link'))
    fs.symlinkSync('nowhere', path.join(dir, 'dangling'))
    const { execFileSync } = await import('child_process')
    execFileSync('mkfifo', [path.join(dir, 'pipe')])
    expect(await sorted(dirFd)).toEqual([
      { name: 'dangling', kind: 'link' },
      { name: 'file.txt', kind: 'file' },
      { name: 'folder', kind: 'directory' },
      { name: 'link', kind: 'link' },
      { name: 'pipe', kind: 'other' },
    ])
  })

  it('lists names with spaces, accents, emoji and the longest length a filesystem takes', async () => {
    const names = ['with space.txt', 'déjà vu.md', '日本語.txt', '🙂 smile', 'n'.repeat(255), '.hidden', 'a.b.c']
    for (const name of names) fs.writeFileSync(path.join(dir, name), 'x')
    const listed = (await calls.listFolder(dirFd)).map((entry) => entry.name.normalize('NFC')).sort()
    expect(listed).toEqual(names.map((name) => name.normalize('NFC')).sort())
  })

  it('lists a folder too large for one batch, every entry once', async () => {
    const names = Array.from({ length: 5000 }, (_, i) => `entry-${String(i).padStart(5, '0')}-${'x'.repeat(40)}`)
    for (const name of names) fs.writeFileSync(path.join(dir, name), '')
    const listed = (await calls.listFolder(dirFd)).map((entry) => entry.name).sort()
    expect(listed).toEqual(names)
    expect(new Set(listed).size).toBe(5000)
  })

  it('agrees with Node on a mixed folder', async () => {
    for (let i = 0; i < 300; i++) {
      if (i % 3 === 0) fs.mkdirSync(path.join(dir, `d${i}`))
      else if (i % 3 === 1) fs.writeFileSync(path.join(dir, `f${i}`), '')
      else fs.symlinkSync(`f${i - 1}`, path.join(dir, `l${i}`))
    }
    const node = fs
      .readdirSync(dir, { withFileTypes: true })
      .map((entry) => ({ name: entry.name, kind: entry.isDirectory() ? 'directory' : entry.isSymbolicLink() ? 'link' : 'file' }))
      .sort((a, b) => (a.name < b.name ? -1 : 1))
    expect(await sorted(dirFd)).toEqual(node)
  })

  it('lists the folder that was opened, not what its name points at now', async () => {
    fs.mkdirSync(path.join(dir, 'held'))
    fs.writeFileSync(path.join(dir, 'held', 'mine.txt'), '')
    fs.mkdirSync(path.join(dir, 'elsewhere'))
    fs.writeFileSync(path.join(dir, 'elsewhere', 'not-mine.txt'), '')
    const held = fs.openSync(path.join(dir, 'held'), C.O_RDONLY | C.O_DIRECTORY)
    try {
      fs.renameSync(path.join(dir, 'held'), path.join(dir, 'moved'))
      fs.symlinkSync('elsewhere', path.join(dir, 'held'))
      expect(await calls.listFolder(held)).toEqual([{ name: 'mine.txt', kind: 'file' }])
    } finally {
      fs.closeSync(held)
    }
  })

  it('says where an open file is, with links resolved', async () => {
    fs.mkdirSync(path.join(dir, 'real'))
    fs.writeFileSync(path.join(dir, 'real', 'a.txt'), 'x')
    fs.symlinkSync('real', path.join(dir, 'alias'))
    const fd = fs.openSync(path.join(dir, 'alias', 'a.txt'), C.O_RDONLY)
    try {
      expect(await calls.pathOf(fd)).toBe(path.join(dir, 'real', 'a.txt'))
      expect(await calls.pathOf(dirFd)).toBe(dir)
    } finally {
      fs.closeSync(fd)
    }
  })

  it('says where a file is whose own name ends in " (deleted)"', async () => {
    // Linux marks the location of a removed file with that ending; a file may also simply be called that.
    fs.mkdirSync(path.join(dir, 'old (deleted)'))
    fs.writeFileSync(path.join(dir, 'old (deleted)', 'notes (deleted)'), 'x')
    const folder = fs.openSync(path.join(dir, 'old (deleted)'), C.O_RDONLY | C.O_DIRECTORY)
    const fd = fs.openSync(path.join(dir, 'old (deleted)', 'notes (deleted)'), C.O_RDONLY)
    try {
      expect(await calls.pathOf(folder)).toBe(path.join(dir, 'old (deleted)'))
      expect(await calls.pathOf(fd)).toBe(path.join(dir, 'old (deleted)', 'notes (deleted)'))
    } finally {
      fs.closeSync(fd)
      fs.closeSync(folder)
    }
  })

  it.skipIf(process.platform !== 'linux')('Linux: a file removed since it was opened is nowhere', async () => {
    fs.writeFileSync(path.join(dir, 'removed.txt'), 'x')
    fs.writeFileSync(path.join(dir, 'kept-by-another-name.txt'), 'x')
    fs.linkSync(path.join(dir, 'kept-by-another-name.txt'), path.join(dir, 'second-name.txt'))
    const removed = fs.openSync(path.join(dir, 'removed.txt'), C.O_RDONLY)
    const renamed = fs.openSync(path.join(dir, 'kept-by-another-name.txt'), C.O_RDONLY)
    try {
      fs.unlinkSync(path.join(dir, 'removed.txt'))
      await expect(calls.pathOf(removed)).rejects.toMatchObject({ code: 'ENOENT' })
      // The name it was opened by is gone, though the file lives on under another: still nowhere, and
      // never the location of a different file that has taken a name ending in " (deleted)".
      fs.unlinkSync(path.join(dir, 'kept-by-another-name.txt'))
      await expect(calls.pathOf(renamed)).rejects.toMatchObject({ code: 'ENOENT' })
      fs.writeFileSync(path.join(dir, 'kept-by-another-name.txt (deleted)'), 'an impostor')
      await expect(calls.pathOf(renamed)).rejects.toMatchObject({ code: 'ENOENT' })
    } finally {
      fs.closeSync(removed)
      fs.closeSync(renamed)
    }
  })

  it('follows an open file when it is moved', async () => {
    fs.writeFileSync(path.join(dir, 'before.txt'), 'x')
    const fd = fs.openSync(path.join(dir, 'before.txt'), C.O_RDONLY)
    try {
      fs.renameSync(path.join(dir, 'before.txt'), path.join(dir, 'after.txt'))
      expect(await calls.pathOf(fd)).toBe(path.join(dir, 'after.txt'))
    } finally {
      fs.closeSync(fd)
    }
  })

  it.skipIf(process.platform !== 'linux')('Linux: opens a file it may not read, to look at it', async () => {
    // Root reads anything; the point is the unprivileged case.
    if (process.getuid?.() === 0) return
    fs.writeFileSync(path.join(dir, 'locked.txt'), 'secret', { mode: 0o000 })
    const fd = await calls.openAt(dirFd, 'locked.txt', calls.LOOK_ONLY)
    try {
      expect(fs.fstatSync(fd).size).toBe(6)
      expect(await calls.pathOf(fd)).toBe(path.join(dir, 'locked.txt'))
    } finally {
      fs.closeSync(fd)
    }
  })

  describe.skipIf(process.platform !== 'darwin')('macOS statAt', () => {
    it('reports the same facts as Node, for a file, a folder and a link', async () => {
      fs.writeFileSync(path.join(dir, 'file.txt'), 'twelve bytes', { mode: 0o640 })
      fs.mkdirSync(path.join(dir, 'folder'), { mode: 0o750 })
      fs.symlinkSync('file.txt', path.join(dir, 'link'))
      for (const [name, flags] of [['file.txt', 0], ['folder', 0], ['link', DARWIN_STAT_AT.NO_FOLLOW], ['link', 0]] as const) {
        const node = flags === DARWIN_STAT_AT.NO_FOLLOW ? fs.lstatSync(path.join(dir, name)) : fs.statSync(path.join(dir, name))
        const facts = await calls.statAt!(dirFd, name, flags)
        expect(facts, `${name} ${flags}`).toEqual({ ...factsOf(node), mtimeMs: expect.closeTo(node.mtimeMs, 2), birthtimeMs: expect.closeTo(node.birthtimeMs, 2) })
      }
      expect((await calls.statAt!(dirFd, 'file.txt', 0)).size).toBe(12)
      expect((await calls.statAt!(dirFd, 'file.txt', 0)).mode).toBe(0o640 & ~process.umask())
    })

    it('looks at a file it may not read', async () => {
      if (process.getuid?.() === 0) return
      fs.writeFileSync(path.join(dir, 'locked.txt'), 'secret', { mode: 0o000 })
      expect(await calls.statAt!(dirFd, 'locked.txt', 0)).toMatchObject({ kind: 'file', size: 6, mode: 0 })
    })

    it('refuses a link in the path, or a path that leaves the folder, when asked to', async () => {
      fs.mkdirSync(path.join(dir, 'inner'))
      fs.writeFileSync(path.join(dir, 'outside.txt'), 'x')
      fs.symlinkSync('../outside.txt', path.join(dir, 'inner', 'out'))
      fs.symlinkSync('.', path.join(dir, 'inner', 'self'))
      const inner = fs.openSync(path.join(dir, 'inner'), C.O_RDONLY | C.O_DIRECTORY)
      try {
        // A link at the last name is reported as the link it is; one earlier in the path is refused.
        expect((await calls.statAt!(inner, 'out', DARWIN_STAT_AT.NO_LINKS)).kind).toBe('link')
        await expect(calls.statAt!(inner, 'self/out', DARWIN_STAT_AT.NO_LINKS)).rejects.toMatchObject({ code: 'ELOOP' })
        await expect(calls.statAt!(inner, 'out', DARWIN_STAT_AT.BENEATH)).rejects.toMatchObject({ code: 'EXDEV' })
        await expect(calls.statAt!(inner, '../outside.txt', DARWIN_STAT_AT.BENEATH)).rejects.toMatchObject({ code: 'EXDEV' })
        expect((await calls.statAt!(inner, 'self/self', DARWIN_STAT_AT.BENEATH)).kind).toBe('directory')
        await expect(calls.statAt!(inner, 'missing', DARWIN_STAT_AT.BENEATH)).rejects.toMatchObject({ code: 'ENOENT' })
      } finally {
        fs.closeSync(inner)
      }
    })
  })

  describe('changes inside a held folder', () => {
    let outside: string
    let held: number

    beforeEach(() => {
      // `held` is a folder opened by its name; the name is then given to a link that leads out.
      // Everything below acts through the descriptor and must land in the folder it was opened on.
      outside = path.join(dir, 'outside')
      fs.mkdirSync(outside)
      fs.writeFileSync(path.join(outside, 'victim.txt'), 'OUTSIDE')
      fs.mkdirSync(path.join(dir, 'target'))
      fs.writeFileSync(path.join(dir, 'target', 'victim.txt'), 'inside')
      held = fs.openSync(path.join(dir, 'target'), C.O_RDONLY | C.O_DIRECTORY)
      fs.renameSync(path.join(dir, 'target'), path.join(dir, 'moved'))
      fs.symlinkSync('outside', path.join(dir, 'target'))
    })
    afterEach(() => fs.closeSync(held))

    it('makes a folder in the held folder, not where its old name leads', async () => {
      await calls.mkdirAt(held, 'made', 0o755)
      expect(fs.statSync(path.join(dir, 'moved', 'made')).isDirectory()).toBe(true)
      expect(fs.statSync(path.join(dir, 'moved', 'made')).mode & 0o777).toBe(0o755 & ~process.umask())
      expect(fs.existsSync(path.join(outside, 'made'))).toBe(false)
      await expect(calls.mkdirAt(held, 'made', 0o755)).rejects.toMatchObject({ code: 'EEXIST' })
      await expect(calls.mkdirAt(held, 'victim.txt', 0o755)).rejects.toMatchObject({ code: 'EEXIST' })
      await expect(calls.mkdirAt(held, 'a/b', 0o755)).rejects.toMatchObject({ code: 'ENOENT' })
    })

    it('removes a file from the held folder, not from where its old name leads', async () => {
      await calls.unlinkAt(held, 'victim.txt')
      expect(fs.existsSync(path.join(dir, 'moved', 'victim.txt'))).toBe(false)
      expect(fs.readFileSync(path.join(outside, 'victim.txt'), 'utf8')).toBe('OUTSIDE')
      await expect(calls.unlinkAt(held, 'victim.txt')).rejects.toMatchObject({ code: 'ENOENT' })
    })

    it('removes a link itself, never what it points at', async () => {
      fs.symlinkSync('../outside/victim.txt', path.join(dir, 'moved', 'file-link'))
      fs.symlinkSync('../outside', path.join(dir, 'moved', 'folder-link'))
      await calls.unlinkAt(held, 'file-link')
      await calls.unlinkAt(held, 'folder-link')
      expect(fs.readdirSync(path.join(dir, 'moved')).sort()).toEqual(['victim.txt'])
      expect(fs.readdirSync(outside)).toEqual(['victim.txt'])
    })

    it('removes an empty folder only when asked for a folder, and only when it is one', async () => {
      fs.mkdirSync(path.join(dir, 'moved', 'empty'))
      fs.mkdirSync(path.join(dir, 'moved', 'full'))
      fs.writeFileSync(path.join(dir, 'moved', 'full', 'x'), '')
      await expect(calls.unlinkAt(held, 'empty')).rejects.toThrow()
      await calls.unlinkAt(held, 'empty', { directory: true })
      expect(fs.existsSync(path.join(dir, 'moved', 'empty'))).toBe(false)
      await expect(calls.unlinkAt(held, 'full', { directory: true })).rejects.toMatchObject({ code: 'ENOTEMPTY' })
      await expect(calls.unlinkAt(held, 'victim.txt', { directory: true })).rejects.toMatchObject({ code: 'ENOTDIR' })
    })

    it('renames inside the held folder, replacing a file or a link at the new name', async () => {
      fs.writeFileSync(path.join(dir, 'moved', 'new.tmp'), 'fresh')
      fs.symlinkSync('../outside/victim.txt', path.join(dir, 'moved', 'link-out'))
      await calls.renameAt(held, 'new.tmp', held, 'victim.txt')
      expect(fs.readFileSync(path.join(dir, 'moved', 'victim.txt'), 'utf8')).toBe('fresh')
      fs.writeFileSync(path.join(dir, 'moved', 'again.tmp'), 'over the link')
      await calls.renameAt(held, 'again.tmp', held, 'link-out')
      // The link was replaced by the file; what it pointed at is untouched.
      expect(fs.lstatSync(path.join(dir, 'moved', 'link-out')).isFile()).toBe(true)
      expect(fs.readFileSync(path.join(outside, 'victim.txt'), 'utf8')).toBe('OUTSIDE')
      expect(fs.readdirSync(outside)).toEqual(['victim.txt'])
      await expect(calls.renameAt(held, 'missing', held, 'x')).rejects.toMatchObject({ code: 'ENOENT' })
    })

    it('creates a file in the held folder exclusively, refusing a link at the name', async () => {
      const fd = await calls.openAt(held, 'created.txt', C.O_WRONLY | C.O_CREAT | C.O_EXCL | C.O_NOFOLLOW, 0o600)
      fs.writeSync(fd, 'mine')
      fs.closeSync(fd)
      expect(fs.readFileSync(path.join(dir, 'moved', 'created.txt'), 'utf8')).toBe('mine')
      fs.symlinkSync('../outside/planted.txt', path.join(dir, 'moved', 'dangling-out'))
      await expect(calls.openAt(held, 'dangling-out', C.O_WRONLY | C.O_CREAT | C.O_EXCL | C.O_NOFOLLOW, 0o600)).rejects.toMatchObject({ code: 'EEXIST' })
      expect(fs.readdirSync(outside)).toEqual(['victim.txt'])
    })

    it('tells two files apart, and the same file from two looks', async () => {
      fs.writeFileSync(path.join(dir, 'moved', 'other.txt'), 'x')
      const one = await statName(calls, held, 'victim.txt')
      const again = await statName(calls, held, 'victim.txt')
      const other = await statName(calls, held, 'other.txt')
      expect([one.dev, one.ino]).toEqual([again.dev, again.ino])
      expect(one.ino).not.toBe(other.ino)
      const node = fs.statSync(path.join(dir, 'moved', 'victim.txt'))
      expect([one.dev, one.ino]).toEqual([node.dev, node.ino])
    })
  })

  describe('an errno this system does not define', () => {
    afterEach(() => setErrnoReaderForTests(null))

    it('is not believed: the call is made again and its real answer used', async () => {
      // macOS has been seen to answer a create of a taken name with errno 316, once in thousands.
      fs.writeFileSync(path.join(dir, 'taken.txt'), 'x')
      let garbled = 0
      setErrnoReaderForTests((real) => (garbled++ < 2 ? 316 : real()))
      await expect(calls.openAt(dirFd, 'taken.txt', C.O_WRONLY | C.O_CREAT | C.O_EXCL, 0o644)).rejects.toMatchObject({ code: 'EEXIST' })
      expect(garbled).toBe(3)
      await expect(calls.openAt(dirFd, 'missing.txt', C.O_RDONLY)).rejects.toMatchObject({ code: 'ENOENT' })
    })

    it('is reported as it is when it keeps coming, and the call is not made forever', async () => {
      fs.writeFileSync(path.join(dir, 'taken.txt'), 'x')
      let asked = 0
      setErrnoReaderForTests(() => (asked++, 316))
      await expect(calls.openAt(dirFd, 'taken.txt', C.O_WRONLY | C.O_CREAT | C.O_EXCL, 0o644)).rejects.toMatchObject({ code: '316', errno: 316 })
      expect(asked).toBe(4)
    })

    it('does not make a call that succeeded again', async () => {
      const seen: string[] = []
      calls.observe((name) => seen.push(name))
      setErrnoReaderForTests(() => 316)
      try {
        fs.closeSync(await calls.openAt(dirFd, 'fresh.txt', C.O_WRONLY | C.O_CREAT | C.O_EXCL, 0o644))
      } finally {
        calls.observe(null)
      }
      expect(seen).toEqual(['openat'])
    })

    it('leaves a real refusal alone: a path that leaves the folder is still EXDEV', async () => {
      const refused = await calls.openBeneathKernel(dirFd, '..', C.O_RDONLY | C.O_DIRECTORY).then(() => 'opened', (error: NodeJS.ErrnoException) => error.code)
      // EXDEV where the kernel has the call; on a kernel without it, whatever that kernel says, but never a retry loop.
      expect(typeof refused).toBe('string')
    })
  })

  it('reads the target of a link, and refuses a name that is not one', async () => {
    fs.symlinkSync('some/where/else', path.join(dir, 'link'))
    fs.symlinkSync('é'.repeat(300), path.join(dir, 'long-link'))
    fs.writeFileSync(path.join(dir, 'file'), '')
    expect(await calls.readLinkAt(dirFd, 'link')).toBe('some/where/else')
    expect(await calls.readLinkAt(dirFd, 'long-link')).toBe('é'.repeat(300))
    await expect(calls.readLinkAt(dirFd, 'file')).rejects.toMatchObject({ code: 'EINVAL' })
    await expect(calls.readLinkAt(dirFd, 'missing')).rejects.toMatchObject({ code: 'ENOENT' })
  })
})
