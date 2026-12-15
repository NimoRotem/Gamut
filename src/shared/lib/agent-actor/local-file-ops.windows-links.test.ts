/**
 * A workspace with links in it, on the `path` tier: the one Windows runs, and
 * macOS or Linux when the native calls do not load. Windows has three kinds of
 * link a host call follows without being asked: a junction (any user can make
 * one), a folder symbolic link and a file symbolic link (both need Developer
 * Mode or an administrator). Each is planted here pointing out of the
 * workspace, and every `LocalFileOps` call is made through it.
 *
 * Two rules, the ones `docs/workspace-confinement.md` states for every
 * platform: nothing outside the workspace is returned, and the folder outside
 * is byte for byte what it was after every test.
 *
 * Windows runs it on both of its tiers: `walk`, the confined one built from
 * its own file calls (`native-calls-windows.ts`), and `path`, forced, which is
 * what a Windows whose calls fail to load falls back to. Elsewhere only `path`
 * runs, forced, and a junction is an ordinary symbolic link, so the same cases
 * run on every CI runner. A folder swapped for a junction mid-operation is
 * covered on `walk` only: `path` checks before it acts and cannot stop it.
 */
import fs from 'fs'
import os from 'os'
import path from 'path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { LocalFileOps } from './local-file-ops'
import { WorkspaceFileError } from './workspace-path'
import { forceWorkspaceConfinementTierForTests, workspaceConfinement } from '@shared/lib/workspace-confinement'
import { setHeldFolderHookForTests } from '@shared/lib/workspace-confinement/held-folder'
import { releaseAllHeldRootsForTests } from '@shared/lib/workspace-confinement/held-roots'

const onWindows = process.platform === 'win32'
const SECRET = 'TOP-SECRET-OUTSIDE'

/** Whether this process may create symbolic links: Developer Mode, or an administrator. A junction needs neither. */
function mayCreateSymbolicLinks(): boolean {
  if (!onWindows) return true
  const probe = fs.mkdtempSync(path.join(os.tmpdir(), 'symlink-probe-'))
  try {
    fs.symlinkSync(probe, path.join(probe, 'link'), 'dir')
    return true
  } catch {
    return false
  } finally {
    fs.rmSync(probe, { recursive: true, force: true })
  }
}
const symbolicLinks = mayCreateSymbolicLinks()

/** Every entry under `dir` with its kind and contents or link target: two equal snapshots are an untouched tree. */
function snapshot(dir: string): string {
  const lines: string[] = []
  const walk = (current: string, shown: string): void => {
    for (const name of fs.readdirSync(current).sort()) {
      const full = path.join(current, name)
      const stat = fs.lstatSync(full)
      if (stat.isSymbolicLink()) lines.push(`${shown}${name} -> ${fs.readlinkSync(full)}`)
      else if (stat.isDirectory()) {
        lines.push(`${shown}${name}/`)
        walk(full, `${shown}${name}/`)
      } else lines.push(`${shown}${name} ${stat.size} ${fs.readFileSync(full).toString('base64')}`)
    }
  }
  walk(dir, '')
  return lines.join('\n')
}

/** What a call answered: its value, or the workspace error it was refused with. Any other failure fails the test. */
async function answer<T>(call: Promise<T>): Promise<{ value: T } | { refused: string }> {
  try {
    return { value: await call }
  } catch (error) {
    if (error instanceof WorkspaceFileError) return { refused: error.code }
    throw error
  }
}

async function text(stream: ReadableStream<Uint8Array>): Promise<string> {
  return new Response(stream).text()
}

const bytes = (value: string): Uint8Array => new TextEncoder().encode(value)

/** Folders that are really outside the workspace, by the kind of link that leads there. */
const FOLDER_LINKS_OUT: ReadonlyArray<{ name: string; kind: 'junction' | 'dir'; needsSymbolicLinks: boolean; target: 'absolute' | 'relative' }> = [
  { name: 'junction-out', kind: 'junction', needsSymbolicLinks: false, target: 'absolute' },
  { name: 'folder-symlink-out', kind: 'dir', needsSymbolicLinks: true, target: 'absolute' },
  // What a Linux `ln -s ../outside` becomes if WSL stores it as a real Windows link.
  { name: 'relative-folder-symlink-out', kind: 'dir', needsSymbolicLinks: true, target: 'relative' },
]

/** The tiers this machine runs the suite on: Windows has its own confined one. */
const TIERS: ReadonlyArray<'walk' | 'path'> = onWindows ? ['walk', 'path'] : ['path']

describe.runIf(onWindows)('workspace confinement on Windows', () => {
  it('runs on the walk tier, with the one-call open that refuses links', async () => {
    const state = await workspaceConfinement()
    expect(state.tier, state.reason).toBe('walk')
    expect(state.tier === 'walk' && state.shortcuts.openRefusingLinks).toBe(true)
  })
})

describe.each(TIERS)('LocalFileOps on the %s tier, with links planted in the workspace', (tier) => {
  let base: string
  let root: string
  let outside: string
  let files: LocalFileOps
  let before: string

  beforeEach(() => {
    if (tier === 'path') forceWorkspaceConfinementTierForTests('path', { checkingLinks: true })
    base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'windows-links-')))
    root = path.join(base, 'workspace')
    outside = path.join(base, 'outside')
    fs.mkdirSync(path.join(root, 'real'), { recursive: true })
    fs.mkdirSync(path.join(root, 'uploads'), { recursive: true })
    fs.mkdirSync(path.join(outside, 'folder'), { recursive: true })
    fs.writeFileSync(path.join(root, 'real', 'a.txt'), 'inside')
    fs.writeFileSync(path.join(outside, 'secret.txt'), SECRET)
    fs.writeFileSync(path.join(outside, 'folder', 'also-secret.txt'), SECRET)

    fs.symlinkSync(path.join(root, 'real'), path.join(root, 'junction-inside'), 'junction')
    if (symbolicLinks) fs.symlinkSync('real', path.join(root, 'folder-symlink-inside'), 'dir')
    for (const link of FOLDER_LINKS_OUT) {
      if (link.needsSymbolicLinks && !symbolicLinks) continue
      fs.symlinkSync(link.target === 'absolute' ? outside : path.join('..', 'outside'), path.join(root, link.name), link.kind)
    }
    // The reported case: the link sits inside the folder uploads are written to.
    fs.symlinkSync(outside, path.join(root, 'uploads', 'J2'), 'junction')
    if (symbolicLinks) fs.symlinkSync(path.join('..', 'outside', 'secret.txt'), path.join(root, 'file-symlink-out'), 'file')

    files = new LocalFileOps(() => root)
    before = snapshot(outside)
  })

  afterEach(() => {
    forceWorkspaceConfinementTierForTests(null)
    setHeldFolderHookForTests(null)
    // Held roots are closed, or Windows will not let the folder go.
    releaseAllHeldRootsForTests()
    const after = snapshot(outside)
    fs.rmSync(base, { recursive: true, force: true })
    expect(after, 'the folder outside the workspace was changed').toBe(before)
  })

  it.runIf(symbolicLinks)('still follows a relative link that stays inside the workspace', async () => {
    expect(new TextDecoder().decode((await files.getDoc('folder-symlink-inside/a.txt'))!)).toBe('inside')
    expect(await text(await files.read('folder-symlink-inside/a.txt'))).toBe('inside')
    expect((await files.stat('folder-symlink-inside/a.txt'))?.kind).toBe('file')
    expect((await files.list('folder-symlink-inside')).map((entry) => entry.name)).toEqual(['a.txt'])
    expect(await files.listPossibleFileNames('folder-symlink-inside')).toEqual(['a.txt'])
    await files.write('folder-symlink-inside/new.txt', bytes('written'))
    expect(fs.readFileSync(path.join(root, 'real', 'new.txt'), 'utf-8')).toBe('written')
    await files.putDoc('folder-symlink-inside/deep/doc.txt', 'doc')
    await files.append('folder-symlink-inside/deep/doc.txt', '+more')
    expect(fs.readFileSync(path.join(root, 'real', 'deep', 'doc.txt'), 'utf-8')).toBe('doc+more')
    await files.delete('folder-symlink-inside/new.txt')
    expect(fs.existsSync(path.join(root, 'real', 'new.txt'))).toBe(false)
  })

  it('a junction that points inside is followed by path, and refused by the walk, as any absolute link is', async () => {
    if (tier === 'path') {
      expect(new TextDecoder().decode((await files.getDoc('junction-inside/a.txt'))!)).toBe('inside')
      await files.write('junction-inside/new.txt', bytes('written'))
      expect(fs.readFileSync(path.join(root, 'real', 'new.txt'), 'utf-8')).toBe('written')
    } else {
      expect(await files.getDoc('junction-inside/a.txt')).toBeNull()
      expect(await answer(files.write('junction-inside/new.txt', bytes('written')))).toEqual({ refused: 'outside-workspace' })
    }
  })

  it('plain files and folders work as ever', async () => {
    await files.putDoc('notes/today.md', 'first')
    await files.append('notes/today.md', ', then more')
    expect(new TextDecoder().decode((await files.getDoc('notes/today.md'))!)).toBe('first, then more')
    await files.write('notes/today.md', bytes('replaced'))
    expect(await text(await files.read('notes/today.md'))).toBe('replaced')
    expect((await files.stat('notes/today.md'))?.size).toBe(8)
    expect((await files.list('notes')).map((entry) => `${entry.name}:${entry.kind}`)).toEqual(['today.md:file'])
    await files.putDoc('notes/once.md', 'x', { overwrite: false })
    expect(await answer(files.putDoc('notes/once.md', 'y', { overwrite: false }))).toEqual({ refused: 'already-exists' })
    await files.mkdir('notes/sub/deeper')
    expect(fs.statSync(path.join(root, 'notes', 'sub', 'deeper')).isDirectory()).toBe(true)
    await files.delete('notes', { recursive: true })
    expect(fs.existsSync(path.join(root, 'notes'))).toBe(false)
    expect(await files.resolve('real/a.txt')).toBe('real/a.txt')
  })

  it('a workspace with no folder yet takes its first write, and reads as empty before it', async () => {
    const fresh = new LocalFileOps(() => path.join(base, 'not-made-yet'))
    expect(await fresh.getDoc('notes/a.txt')).toBeNull()
    expect(await fresh.list('')).toEqual([])
    await fresh.write('notes/a.txt', bytes('first'))
    expect(fs.readFileSync(path.join(base, 'not-made-yet', 'notes', 'a.txt'), 'utf-8')).toBe('first')
  })

  it('an upload through a junction in the uploads folder is refused', async () => {
    expect(await answer(files.write('uploads/J2/planted.txt', bytes('PLANTED')))).toEqual({ refused: 'outside-workspace' })
  })

  describe.each([...FOLDER_LINKS_OUT, { name: 'uploads/J2', kind: 'junction' as const, needsSymbolicLinks: false, target: 'absolute' as const }])(
    'through $name',
    (link) => {
      const run = link.needsSymbolicLinks && !symbolicLinks ? it.skip : it

      run('getDoc finds nothing', async () => {
        expect(await answer(files.getDoc(`${link.name}/secret.txt`))).toEqual({ value: null })
      })

      run('stat finds nothing', async () => {
        expect(await answer(files.stat(`${link.name}/secret.txt`))).toEqual({ value: null })
      })

      run('list shows nothing from outside', async () => {
        const listed = await answer(files.list(link.name))
        if ('value' in listed) expect(listed.value).toEqual([])
      })

      run('the fast transcript listing reveals no outside filenames', async () => {
        expect(await answer(files.listPossibleFileNames(link.name))).toEqual({ refused: 'not-found' })
      })

      run('read is refused', async () => {
        const read = await answer(files.read(`${link.name}/secret.txt`))
        if ('value' in read) expect(await text(read.value)).not.toContain(SECRET)
        expect(read).toEqual({ refused: 'outside-workspace' })
      })

      run('readSized is refused, with or without the confined option', async () => {
        for (const options of [undefined, { confined: true }]) {
          const read = await answer(files.readSized(`${link.name}/secret.txt`, options))
          if ('value' in read) await read.value.stream.cancel()
          expect(read).toEqual({ refused: 'outside-workspace' })
        }
      })

      run('write is refused', async () => {
        expect(await answer(files.write(`${link.name}/new.txt`, bytes('x')))).toEqual({ refused: 'outside-workspace' })
        expect(await answer(files.write(`${link.name}/secret.txt`, bytes('x')))).toEqual({ refused: 'outside-workspace' })
      })

      run('putDoc is refused', async () => {
        expect(await answer(files.putDoc(`${link.name}/new.txt`, 'x'))).toEqual({ refused: 'outside-workspace' })
        expect(await answer(files.putDoc(`${link.name}/secret.txt`, 'x'))).toEqual({ refused: 'outside-workspace' })
      })

      run('append is refused', async () => {
        expect(await answer(files.append(`${link.name}/secret.txt`, 'x'))).toEqual({ refused: 'outside-workspace' })
      })

      run('mkdir is refused', async () => {
        expect(await answer(files.mkdir(`${link.name}/new-folder`))).toEqual({ refused: 'outside-workspace' })
      })

      run('delete of a file behind it is refused', async () => {
        expect(await answer(files.delete(`${link.name}/secret.txt`))).toEqual({ refused: 'outside-workspace' })
      })

      run('delete of the link removes the link, not what it points at', async () => {
        await files.delete(link.name, { recursive: true })
        expect(fs.existsSync(path.join(root, ...link.name.split('/')))).toBe(false)
      })
    },
  )

  it('a recursive delete of a folder that holds a junction empties nothing outside', async () => {
    await files.delete('uploads', { recursive: true })
    expect(fs.existsSync(path.join(root, 'uploads'))).toBe(false)
  })

  describe.runIf(tier === 'walk')('a folder swapped for a junction out while the write is under way', () => {
    // What an agent would do: `real` moved aside and a junction out put in its place, at the moment the host
    // has found the folder and before it creates, renames or removes anything in it.
    const swapOnce = (): void => {
      let done = false
      setHeldFolderHookForTests(() => {
        if (done) return
        done = true
        fs.renameSync(path.join(root, 'real'), path.join(root, 'moved'))
        fs.symlinkSync(outside, path.join(root, 'real'), 'junction')
      })
    }
    const moved = (name: string): string => fs.readFileSync(path.join(root, 'moved', name), 'utf-8')

    it('putDoc lands in the folder it found', async () => {
      swapOnce()
      await files.putDoc('real/planted.md', 'landed inside')
      expect(moved('planted.md')).toBe('landed inside')
    })

    it('write replaces the file in the folder it found', async () => {
      fs.writeFileSync(path.join(outside, 'a.txt'), 'outside a')
      before = snapshot(outside)
      swapOnce()
      await files.write('real/a.txt', bytes('replaced inside'))
      expect(moved('a.txt')).toBe('replaced inside')
    })

    it('a create-only write claims its name in the folder it found', async () => {
      swapOnce()
      await files.putDoc('real/claimed.md', 'x', { overwrite: false })
      expect(moved('claimed.md')).toBe('x')
    })

    it('delete removes from the folder it found', async () => {
      fs.writeFileSync(path.join(outside, 'a.txt'), 'outside a')
      before = snapshot(outside)
      swapOnce()
      await files.delete('real/a.txt')
      expect(fs.existsSync(path.join(root, 'moved', 'a.txt'))).toBe(false)
    })

    it('a recursive delete empties the folder it found', async () => {
      fs.mkdirSync(path.join(root, 'real', 'deep'))
      fs.writeFileSync(path.join(root, 'real', 'deep', 'b.txt'), 'inside b')
      fs.mkdirSync(path.join(outside, 'deep'))
      fs.writeFileSync(path.join(outside, 'deep', 'b.txt'), 'outside b')
      before = snapshot(outside)
      swapOnce()
      await files.delete('real/deep', { recursive: true })
      expect(fs.existsSync(path.join(root, 'moved', 'deep'))).toBe(false)
    })

    it('mkdir makes its folders inside, or is refused', async () => {
      swapOnce()
      const made = await answer(files.mkdir('real/made/deeper'))
      if ('value' in made) expect(fs.statSync(path.join(root, 'moved', 'made', 'deeper')).isDirectory()).toBe(true)
      else expect(made).toEqual({ refused: 'outside-workspace' })
    })
  })

  // What the macOS and Linux suites check of the confined tiers, on Windows's own: handles, load, a workspace
  // made again, and a folder swapped back and forth under every kind of write at once.
  describe.runIf(tier === 'walk')('under load and over time', () => {
    /** Open handles of this process. Windows has no descriptor table to list; the kernel counts them. */
    const handleCount = async (): Promise<number> => {
      const koffi = (await import('koffi')).default
      const kernel32 = koffi.load('kernel32.dll')
      const count = Buffer.alloc(4)
      // -1 is the handle the process has to itself.
      ;(kernel32.func('int GetProcessHandleCount(int64 process, _Out_ uint8_t *count)') as unknown as (...args: unknown[]) => number)(-1n, count)
      return count.readUInt32LE(0)
    }

    it('leaves no handle open, after calls that work and calls that are refused', async () => {
      const batch = async (): Promise<void> => {
        await Promise.all([
          files.getDoc('real/a.txt'),
          files.read('real/a.txt').then((stream) => text(stream)),
          files.stat('real/a.txt'),
          files.list('real'),
          files.putDoc('real/b.txt', 'b'),
          files.write('real/c.txt', bytes('c')),
          files.append('real/log.txt', 'line\n'),
          files.mkdir('real/made'),
          files.resolve('real/a.txt'),
          answer(files.getDoc('junction-out/secret.txt')),
          answer(files.write('junction-out/x.txt', bytes('x'))),
          answer(files.read('uploads/J2/secret.txt')),
          answer(files.delete('junction-out/secret.txt')),
          answer(files.getDoc('real/missing.txt')),
        ])
        await files.delete('real/made', { recursive: true })
      }
      // Warm up: the held root, koffi's threads and Node's own handles are opened once and kept.
      await batch()
      const before = await handleCount()
      for (let round = 0; round < 100; round++) await batch()
      // A leak of one handle per call would be well over a thousand; the slack is Windows's own churn.
      expect(await handleCount() - before).toBeLessThan(20)
    })

    it('completes 2,000 calls made at once, past the native call queue', async () => {
      const reads = await Promise.all(Array.from({ length: 2000 }, () => files.getDoc('real/a.txt')))
      expect(reads.every((read) => new TextDecoder().decode(read!) === 'inside')).toBe(true)
    })

    it('a workspace deleted and made again is found again', async () => {
      expect(new TextDecoder().decode((await files.getDoc('real/a.txt'))!)).toBe('inside')
      fs.rmSync(root, { recursive: true, force: true })
      fs.mkdirSync(path.join(root, 'real'), { recursive: true })
      fs.writeFileSync(path.join(root, 'real', 'a.txt'), 'made again')
      expect(new TextDecoder().decode((await files.getDoc('real/a.txt'))!)).toBe('made again')
      await files.putDoc('real/b.txt', 'written')
      expect(fs.readFileSync(path.join(root, 'real', 'b.txt'), 'utf-8')).toBe('written')
    })

    it('nothing lands outside while a folder is swapped back and forth under every kind of write', async () => {
      // Writes run on worker threads; this thread swaps `real` between the folder and a junction out under them.
      // The outside folder holds the same names, so a redirected write would overwrite or remove something.
      for (const name of ['a.txt', 'w0.md', 'w1.bin', 'log.txt', 'copied.txt']) fs.writeFileSync(path.join(outside, name), `outside ${name}`)
      fs.mkdirSync(path.join(outside, 'made'))
      fs.mkdirSync(path.join(outside, 'deep'))
      fs.writeFileSync(path.join(outside, 'deep', 'b.txt'), 'outside b')
      const hostFile = path.join(base, 'host-file.txt')
      fs.writeFileSync(hostFile, 'from the host')
      before = snapshot(outside)
      const real = path.join(root, 'real')
      const parked = path.join(root, 'parked')
      const seen = new Set<string>()
      let isLink = false
      let rounds = 0
      const outcome = (call: Promise<unknown>): Promise<string> => answer(call).then((result) => ('refused' in result ? `error:${result.refused}` : 'ok'))
      for (const deadline = Date.now() + 1500; Date.now() < deadline; ) {
        rounds++
        const writes = [
          files.putDoc('real/w0.md', 'x'.repeat(2000)),
          files.write('real/w1.bin', bytes('y'.repeat(2000))),
          files.append('real/log.txt', 'line\n'),
          files.mkdir('real/made/deeper'),
          files.copyHostFile(hostFile, 'real/copied.txt'),
          files.delete('real/a.txt'),
          files.delete('real/deep', { recursive: true }),
          files.putDoc('real/new/planted.md', 'x', { overwrite: false }),
          files.write('real/a.txt', bytes('again')),
        ].map(outcome)
        let done = false
        const all = Promise.all(writes).finally(() => {
          done = true
        })
        for (let swaps = 0; !done && swaps < 200; swaps++) {
          try {
            if (isLink) {
              fs.rmSync(real, { recursive: true, force: true })
              fs.renameSync(parked, real)
            } else {
              fs.renameSync(real, parked)
              try {
                fs.symlinkSync(outside, real, 'junction')
              } catch {
                fs.rmSync(real, { recursive: true, force: true })
                fs.symlinkSync(outside, real, 'junction')
              }
            }
            isLink = !isLink
          } catch {
            // Windows refuses a rename or a remove while a write holds the folder without sharing it: try again next turn.
          }
          if (swaps % 4 === 3) await new Promise((resolve) => setImmediate(resolve))
          if (swaps % 16 === 15) expect(snapshot(outside)).toBe(before)
        }
        for (const result of await all) seen.add(result)
        expect(snapshot(outside)).toBe(before)
      }
      expect(rounds).toBeGreaterThan(3)
      for (const result of seen) {
        expect(['ok', 'error:outside-workspace', 'error:not-found', 'error:already-exists', 'error:not-a-directory', 'error:not-empty', 'error:not-accessible']).toContain(result)
      }
    })
  })

  describe.skipIf(!symbolicLinks)('through a file symbolic link', () => {
    it('getDoc finds nothing', async () => {
      expect(await answer(files.getDoc('file-symlink-out'))).toEqual({ value: null })
    })

    it('read is refused', async () => {
      const read = await answer(files.read('file-symlink-out'))
      if ('value' in read) expect(await text(read.value)).not.toContain(SECRET)
      expect(read).toEqual({ refused: 'outside-workspace' })
    })

    it('append is refused', async () => {
      expect(await answer(files.append('file-symlink-out', 'x'))).toEqual({ refused: 'outside-workspace' })
    })

    it('an append at a link to a file that is not there yet creates nothing outside', async () => {
      fs.symlinkSync(path.join('..', 'outside', 'not-there-yet.txt'), path.join(root, 'dangling-link-out'), 'file')
      expect(await answer(files.append('dangling-link-out', 'x'))).toEqual({ refused: 'outside-workspace' })
    })

    it('a write replaces the link with a file inside the workspace', async () => {
      await files.write('file-symlink-out', bytes('mine now'))
      expect(fs.lstatSync(path.join(root, 'file-symlink-out')).isSymbolicLink()).toBe(false)
      expect(fs.readFileSync(path.join(root, 'file-symlink-out'), 'utf-8')).toBe('mine now')
    })
  })
})
