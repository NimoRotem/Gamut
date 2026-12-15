/**
 * Writes to a workspace an agent has tampered with. The agent owns the
 * workspace folder and runs while the host writes to it, so a write must not
 * only refuse a link that is there when it starts: it must land inside the
 * workspace when a folder is swapped for a link half way through.
 *
 * One rule is checked after every single test here, whatever it was about:
 * the folder outside the workspace is byte for byte what it was.
 *
 * Each case runs on every confinement tier this machine has: `kernel`, and
 * `walk`, the folder-by-folder fallback for older systems, forced.
 */
import fs from 'fs'
import os from 'os'
import path from 'path'
import { execFileSync } from 'child_process'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { LocalFileOps } from './local-file-ops'
import { WorkspaceFileError } from './workspace-path'
import { forceWorkspaceConfinementTierForTests, NativeCallError, workspaceConfinement, type ConfinementTier } from '@shared/lib/workspace-confinement'
import { setHeldFolderHookForTests } from '@shared/lib/workspace-confinement/held-folder'
import { releaseAllHeldRootsForTests } from '@shared/lib/workspace-confinement/held-roots'

const supported = process.platform === 'linux' || process.platform === 'darwin'
const SECRET = 'TOP-SECRET-OUTSIDE'

const openFdCount = (): number => fs.readdirSync(process.platform === 'linux' ? '/proc/self/fd' : '/dev/fd').length
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 20))
const stream = (...parts: string[]): ReadableStream<Uint8Array> =>
  new ReadableStream({
    start(controller) {
      for (const part of parts) controller.enqueue(new TextEncoder().encode(part))
      controller.close()
    },
  })

/** The error code a call fails with, or `ok`. */
async function outcome(call: Promise<unknown>): Promise<string> {
  try {
    await call
    return 'ok'
  } catch (error) {
    if (error instanceof WorkspaceFileError) return `error:${error.code}`
    throw error
  }
}

/** Every entry under `dir` with its kind, mode, and contents or link target: two equal snapshots are an untouched tree. */
function snapshot(dir: string): string {
  const lines: string[] = []
  const walk = (current: string, shown: string): void => {
    for (const name of fs.readdirSync(current).sort()) {
      const full = path.join(current, name)
      const stat = fs.lstatSync(full)
      const mode = (stat.mode & 0o777).toString(8)
      if (stat.isSymbolicLink()) lines.push(`${shown}${name} -> ${fs.readlinkSync(full)}`)
      else if (stat.isDirectory()) {
        lines.push(`${shown}${name}/ ${mode}`)
        walk(full, `${shown}${name}/`)
      } else if (stat.isFile()) lines.push(`${shown}${name} ${mode} ${stat.size} ${fs.readFileSync(full).toString('base64')}`)
      else lines.push(`${shown}${name} other`)
    }
  }
  walk(dir, '')
  return lines.join('\n')
}

/** The names left in a workspace by writes that staged a file and did not clean it up. */
function strayTempFiles(dir: string): string[] {
  const found: string[] = []
  const walk = (current: string): void => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      if (entry.name.endsWith('.tmp')) found.push(path.join(current, entry.name))
      if (entry.isDirectory()) walk(path.join(current, entry.name))
    }
  }
  if (fs.existsSync(dir) && fs.lstatSync(dir).isDirectory()) walk(dir)
  return found
}

interface Planted {
  base: string
  root: string
  outside: string
  hostFile: string
  files: LocalFileOps
}

function plant(): Planted {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'confined-writes-')))
  const root = path.join(base, 'workspace')
  const outside = path.join(base, 'outside')
  fs.mkdirSync(path.join(root, 'real', 'deep'), { recursive: true })
  fs.mkdirSync(path.join(outside, 'folder', 'nested'), { recursive: true })
  fs.writeFileSync(path.join(root, 'real', 'a.txt'), 'inside')
  fs.writeFileSync(path.join(root, 'real', 'deep', 'b.txt'), 'deep inside')
  fs.writeFileSync(path.join(outside, 'secret.txt'), SECRET, { mode: 0o600 })
  fs.writeFileSync(path.join(outside, 'folder', 'also-secret.txt'), SECRET)
  fs.writeFileSync(path.join(outside, 'folder', 'nested', 'deep-secret.txt'), SECRET)
  // A file of this machine's own, to copy into the workspace.
  const hostFile = path.join(base, 'host-file.txt')
  fs.writeFileSync(hostFile, 'from the host', { mode: 0o640 })
  fs.chmodSync(hostFile, 0o640)
  // Links that stay inside.
  fs.symlinkSync('real/a.txt', path.join(root, 'file-link-inside'))
  fs.symlinkSync('real', path.join(root, 'folder-link-inside'))
  // Links that lead out.
  fs.symlinkSync('../outside/secret.txt', path.join(root, 'file-link-out'))
  fs.symlinkSync('../outside', path.join(root, 'folder-link-out'))
  fs.symlinkSync(outside, path.join(root, 'absolute-folder-link-out'))
  fs.symlinkSync('../../outside', path.join(root, 'real', 'nested-folder-link-out'))
  fs.symlinkSync('../outside/not-there-yet.txt', path.join(root, 'dangling-link-out'))
  // Links that lead nowhere inside.
  fs.symlinkSync('missing-target', path.join(root, 'dangling-link'))
  return { base, root, outside, hostFile, files: new LocalFileOps(() => root) }
}

/** Folders that are really outside the workspace, reached through a link. A write below any of them must be refused. */
const OUTSIDE_FOLDERS = [
  'folder-link-out',
  'absolute-folder-link-out',
  'real/nested-folder-link-out',
  'folder-link-inside/nested-folder-link-out',
  'folder-link-out/folder',
  'folder-link-out/folder/nested',
]

describe.skipIf(!supported)('LocalFileOps writes to a tampered workspace', () => {
  let machineTier: ConfinementTier

  beforeAll(async () => {
    forceWorkspaceConfinementTierForTests(null)
    machineTier = (await workspaceConfinement()).tier
  })

  // `walk` uses the one-call shortcuts this machine has been shown to honour (macOS has some, Linux none).
  // The third way drops them: a Mac whose kernel knows no such flag, where every open is the full walk.
  // On Linux that is what `walk` already is, so it is not run twice there.
  const ways = [
    { name: 'kernel tier', tier: 'kernel', withoutShortcuts: false },
    { name: 'walk tier', tier: 'walk', withoutShortcuts: false },
    ...(process.platform === 'darwin' ? [{ name: 'walk tier, every folder walked', tier: 'walk', withoutShortcuts: true } as const] : []),
  ] as const

  for (const way of ways) {
    const { tier } = way
    describe(way.name, () => {
      let space: Planted
      let files: LocalFileOps
      let outsideBefore: string
      const inside = (...parts: string[]): string => path.join(space.root, ...parts)
      const text = (...parts: string[]): string => fs.readFileSync(inside(...parts), 'utf8')

      beforeEach((context) => {
        if (tier === 'kernel' && machineTier !== 'kernel') context.skip()
        forceWorkspaceConfinementTierForTests(tier, { withoutShortcuts: way.withoutShortcuts })
        space = plant()
        files = space.files
        outsideBefore = snapshot(space.outside)
      })

      afterEach(() => {
        setHeldFolderHookForTests(null)
        vi.restoreAllMocks()
        forceWorkspaceConfinementTierForTests(null)
        releaseAllHeldRootsForTests()
        if (!space) return
        try {
          // The rule every test here is held to: nothing outside the workspace was created, changed or removed.
          expect(snapshot(space.outside)).toBe(outsideBefore)
          expect(fs.readFileSync(space.hostFile, 'utf8')).toBe('from the host')
        } finally {
          fs.rmSync(space.base, { recursive: true, force: true })
        }
      })

      describe('plain paths', () => {
        it('writes, appends, makes folders, copies and deletes as it always did', async () => {
          await files.putDoc('notes/today.md', 'hello')
          expect(await files.write('uploads/a/b/c.bin', stream('one', 'two'))).toEqual({ size: 6 })
          await files.append('logs/run.log', 'first\n')
          await files.append('logs/run.log', 'second\n')
          await files.mkdir('made/deep/er')
          await files.copyHostFile(space.hostFile, 'made/copied.txt')
          expect(text('notes', 'today.md')).toBe('hello')
          expect(text('uploads', 'a', 'b', 'c.bin')).toBe('onetwo')
          expect(text('logs', 'run.log')).toBe('first\nsecond\n')
          expect(fs.statSync(inside('made', 'deep', 'er')).isDirectory()).toBe(true)
          expect(text('made', 'copied.txt')).toBe('from the host')
          await files.delete('notes/today.md')
          await files.delete('made', { recursive: true })
          expect(fs.existsSync(inside('notes', 'today.md'))).toBe(false)
          expect(fs.existsSync(inside('made'))).toBe(false)
        })

        it('makes the workspace folder on the first write of each kind', async () => {
          const fresh = (name: string): [LocalFileOps, string] => {
            const root = path.join(space.base, name, 'workspace')
            return [new LocalFileOps(() => root), root]
          }
          const [byPutDoc, a] = fresh('a')
          await byPutDoc.putDoc('x.txt', 'x')
          const [byWrite, b] = fresh('b')
          await byWrite.write('deep/x.txt', stream('x'))
          const [byAppend, c] = fresh('c')
          await byAppend.append('x.log', 'x')
          const [byMkdir, d] = fresh('d')
          await byMkdir.mkdir('')
          const [byMkdirDeep, e] = fresh('e')
          await byMkdirDeep.mkdir('x/y')
          expect(fs.readFileSync(path.join(a, 'x.txt'), 'utf8')).toBe('x')
          expect(fs.readFileSync(path.join(b, 'deep', 'x.txt'), 'utf8')).toBe('x')
          expect(fs.readFileSync(path.join(c, 'x.log'), 'utf8')).toBe('x')
          expect(fs.statSync(d).isDirectory()).toBe(true)
          expect(fs.statSync(path.join(e, 'x', 'y')).isDirectory()).toBe(true)
        })

        it('a copy does not make the workspace or the folder: that is its caller\'s to do', async () => {
          const fresh = new LocalFileOps(() => path.join(space.base, 'never', 'workspace'))
          expect(await outcome(fresh.copyHostFile(space.hostFile, 'x.txt'))).toBe('error:not-found')
          expect(await outcome(files.copyHostFile(space.hostFile, 'no-such-folder/x.txt'))).toBe('error:not-found')
          expect(fs.existsSync(inside('no-such-folder'))).toBe(false)
        })

        it('refuses the root itself as a file', async () => {
          expect(await outcome(files.putDoc('', 'x'))).toBe('error:invalid-path')
          expect(await outcome(files.write('', stream('x')))).toBe('error:invalid-path')
          expect(await outcome(files.append('', 'x'))).toBe('error:invalid-path')
          expect(await outcome(files.delete(''))).toBe('error:invalid-path')
          expect(await outcome(files.delete('', { recursive: true }))).toBe('error:invalid-path')
          expect(await outcome(files.copyHostFile(space.hostFile, ''))).toBe('error:invalid-path')
        })
      })

      describe('links that stay inside', () => {
        it('a folder link is written through, into the folder it names', async () => {
          await files.putDoc('folder-link-inside/new.md', 'via link')
          await files.write('folder-link-inside/deep/w.bin', stream('w'))
          await files.append('folder-link-inside/a.txt', '+more')
          await files.mkdir('folder-link-inside/made')
          await files.copyHostFile(space.hostFile, 'folder-link-inside/copied.txt')
          expect(text('real', 'new.md')).toBe('via link')
          expect(text('real', 'deep', 'w.bin')).toBe('w')
          expect(text('real', 'a.txt')).toBe('inside+more')
          expect(fs.statSync(inside('real', 'made')).isDirectory()).toBe(true)
          expect(text('real', 'copied.txt')).toBe('from the host')
          await files.delete('folder-link-inside/new.md')
          expect(fs.existsSync(inside('real', 'new.md'))).toBe(false)
        })

        it('a link at the file\'s own name is replaced by a write, and the file it pointed at is left alone', async () => {
          await files.putDoc('file-link-inside', 'replaced')
          expect(fs.lstatSync(inside('file-link-inside')).isFile()).toBe(true)
          expect(text('file-link-inside')).toBe('replaced')
          expect(text('real', 'a.txt')).toBe('inside')
        })

        it('an append goes through a link that stays inside', async () => {
          await files.append('file-link-inside', '+appended')
          expect(fs.lstatSync(inside('file-link-inside')).isSymbolicLink()).toBe(true)
          expect(text('real', 'a.txt')).toBe('inside+appended')
        })

        it('a delete removes the link, not what it points at', async () => {
          await files.delete('file-link-inside')
          await files.delete('folder-link-inside', { recursive: true })
          expect(fs.existsSync(inside('file-link-inside'))).toBe(false)
          expect(fs.lstatSync(inside('real', 'a.txt')).isFile()).toBe(true)
          expect(text('real', 'deep', 'b.txt')).toBe('deep inside')
        })
      })

      describe('links that lead out', () => {
        describe.each(OUTSIDE_FOLDERS)('below %s', (folder) => {
          it('putDoc and write are refused', async () => {
            expect(await outcome(files.putDoc(`${folder}/planted.md`, 'x'))).toBe('error:outside-workspace')
            expect(await outcome(files.write(`${folder}/planted.bin`, stream('x')))).toBe('error:outside-workspace')
            expect(await outcome(files.write(`${folder}/planted.bin`, stream('x'), { confined: true }))).toBe('error:outside-workspace')
            expect(await outcome(files.write(`${folder}/new/deeper/planted.bin`, stream('x')))).toBe('error:outside-workspace')
            expect(await outcome(files.putDoc(`${folder}/planted.md`, 'x', { overwrite: false }))).toBe('error:outside-workspace')
          })

          it('append is refused', async () => {
            expect(await outcome(files.append(`${folder}/planted.log`, 'x'))).toBe('error:outside-workspace')
            expect(await outcome(files.append(`${folder}/new/planted.log`, 'x'))).toBe('error:outside-workspace')
          })

          it('mkdir is refused', async () => {
            expect(await outcome(files.mkdir(`${folder}/planted-folder`))).toBe('error:outside-workspace')
            expect(await outcome(files.mkdir(`${folder}/a/b/c`))).toBe('error:outside-workspace')
            expect(await outcome(files.mkdir(folder))).toBe('error:outside-workspace')
          })

          it('copyHostFile is refused', async () => {
            expect(await outcome(files.copyHostFile(space.hostFile, `${folder}/planted.txt`))).toBe('error:outside-workspace')
          })

          it('delete is refused, plain and recursive', async () => {
            expect(await outcome(files.delete(`${folder}/secret.txt`))).toBe('error:outside-workspace')
            expect(await outcome(files.delete(`${folder}/also-secret.txt`))).toBe('error:outside-workspace')
            expect(await outcome(files.delete(`${folder}/nested`, { recursive: true }))).toBe('error:outside-workspace')
            expect(await outcome(files.delete(`${folder}/not-there`))).toBe('error:outside-workspace')
          })
        })

        it('an existing outside file is not overwritten, appended to or deleted through a folder link', async () => {
          expect(await outcome(files.putDoc('folder-link-out/secret.txt', 'pwned'))).toBe('error:outside-workspace')
          expect(await outcome(files.write('folder-link-out/secret.txt', stream('pwned')))).toBe('error:outside-workspace')
          expect(await outcome(files.append('folder-link-out/secret.txt', 'pwned'))).toBe('error:outside-workspace')
          expect(await outcome(files.copyHostFile(space.hostFile, 'folder-link-out/secret.txt'))).toBe('error:outside-workspace')
          expect(await outcome(files.delete('folder-link-out/secret.txt'))).toBe('error:outside-workspace')
        })

        it('a write to a link that leads out replaces the link with a file, inside', async () => {
          await files.putDoc('file-link-out', 'now a file')
          expect(fs.lstatSync(inside('file-link-out')).isFile()).toBe(true)
          expect(text('file-link-out')).toBe('now a file')
          await files.write('dangling-link-out', stream('also a file'))
          expect(fs.lstatSync(inside('dangling-link-out')).isFile()).toBe(true)
          // The file the dangling link named was never created.
          expect(fs.existsSync(path.join(space.outside, 'not-there-yet.txt'))).toBe(false)
        })

        it('a copy onto a link that leads out replaces the link with the copy, inside', async () => {
          await files.copyHostFile(space.hostFile, 'file-link-out')
          await files.copyHostFile(space.hostFile, 'dangling-link-out')
          expect(fs.lstatSync(inside('file-link-out')).isFile()).toBe(true)
          expect(text('file-link-out')).toBe('from the host')
          expect(text('dangling-link-out')).toBe('from the host')
        })

        it('an append to a link that leads out is refused, there or not', async () => {
          expect(await outcome(files.append('file-link-out', 'pwned'))).toBe('error:outside-workspace')
          expect(await outcome(files.append('dangling-link-out', 'created'))).toBe('error:outside-workspace')
        })

        it('a create-only write does not take a name held by a link', async () => {
          expect(await outcome(files.putDoc('file-link-out', 'x', { overwrite: false }))).toBe('error:already-exists')
          expect(await outcome(files.write('dangling-link-out', stream('x'), { overwrite: false }))).toBe('error:already-exists')
          expect(fs.lstatSync(inside('file-link-out')).isSymbolicLink()).toBe(true)
        })

        it('a delete of the link removes the link only', async () => {
          await files.delete('file-link-out')
          await files.delete('folder-link-out')
          await files.delete('absolute-folder-link-out', { recursive: true })
          await files.delete('dangling-link-out')
          expect(fs.readdirSync(space.root).sort()).toEqual(['dangling-link', 'file-link-inside', 'folder-link-inside', 'real'])
        })

        it('a cross-agent delete refuses a link outright', async () => {
          expect(await outcome(files.delete('file-link-out', { confined: true }))).toBe('error:outside-workspace')
          expect(await outcome(files.delete('file-link-inside', { confined: true }))).toBe('error:outside-workspace')
          expect(fs.lstatSync(inside('file-link-out')).isSymbolicLink()).toBe(true)
        })

        it('a recursive delete of a tree full of links out removes the links and nothing they point at', async () => {
          fs.mkdirSync(inside('tree', 'a', 'b'), { recursive: true })
          fs.writeFileSync(inside('tree', 'a', 'file.txt'), 'x')
          fs.symlinkSync('../../outside', inside('tree', 'link-to-outside'))
          fs.symlinkSync('../../../outside/folder', inside('tree', 'a', 'link-to-outside-folder'))
          fs.symlinkSync('../../../../outside/secret.txt', inside('tree', 'a', 'b', 'link-to-secret'))
          fs.symlinkSync(space.outside, inside('tree', 'a', 'b', 'absolute-link'))
          fs.symlinkSync('nowhere', inside('tree', 'a', 'dangling'))
          execFileSync('mkfifo', [inside('tree', 'a', 'pipe')])
          await files.delete('tree', { recursive: true })
          expect(fs.existsSync(inside('tree'))).toBe(false)
          // And the same for the folder the workspace started with, which holds a link out of its own.
          await files.delete('real', { recursive: true })
          expect(fs.existsSync(inside('real'))).toBe(false)
        })

        it('making a folder where a link to nowhere sits is refused as "a file is in the way"', async () => {
          expect(await outcome(files.mkdir('dangling-link'))).toBe('error:not-a-directory')
          expect(await outcome(files.mkdir('dangling-link/below'))).toBe('error:not-a-directory')
          expect(await outcome(files.mkdir('dangling-link-out'))).toBe('error:outside-workspace')
          expect(await outcome(files.putDoc('dangling-link/x.txt', 'x'))).toBe('error:not-a-directory')
        })
      })

      describe('a folder swapped for a link out while the write is under way', () => {
        // The swap an agent can make: `real` moved aside and a link out put in its place, at the moment
        // the host has found the folder and before it creates, renames or removes anything in it.
        const swapOnce = (): void => {
          let done = false
          setHeldFolderHookForTests(() => {
            if (done) return
            done = true
            fs.renameSync(inside('real'), inside('moved'))
            fs.symlinkSync('../outside', inside('real'))
          })
        }

        it('putDoc lands in the folder it found', async () => {
          swapOnce()
          await files.putDoc('real/planted.md', 'landed inside')
          expect(text('moved', 'planted.md')).toBe('landed inside')
        })

        it('write lands in the folder it found, for a new file and for one it replaces', async () => {
          fs.writeFileSync(path.join(space.outside, 'a.txt'), 'outside a')
          outsideBefore = snapshot(space.outside)
          swapOnce()
          await files.write('real/a.txt', stream('replaced inside'))
          expect(text('moved', 'a.txt')).toBe('replaced inside')
        })

        it('a create-only write claims its name in the folder it found', async () => {
          swapOnce()
          await files.putDoc('real/claimed.md', 'x', { overwrite: false })
          expect(text('moved', 'claimed.md')).toBe('x')
        })

        it('copyHostFile lands in the folder it found', async () => {
          swapOnce()
          await files.copyHostFile(space.hostFile, 'real/copied.txt')
          expect(text('moved', 'copied.txt')).toBe('from the host')
        })

        it('delete removes from the folder it found', async () => {
          fs.writeFileSync(path.join(space.outside, 'a.txt'), 'outside a')
          outsideBefore = snapshot(space.outside)
          swapOnce()
          await files.delete('real/a.txt')
          expect(fs.existsSync(inside('moved', 'a.txt'))).toBe(false)
        })

        it('a recursive delete empties the folder it found', async () => {
          fs.mkdirSync(path.join(space.outside, 'deep'))
          fs.writeFileSync(path.join(space.outside, 'deep', 'b.txt'), 'outside b')
          outsideBefore = snapshot(space.outside)
          swapOnce()
          await files.delete('real/deep', { recursive: true })
          expect(fs.existsSync(inside('moved', 'deep'))).toBe(false)
        })

        it('mkdir makes the folders in the folder it found', async () => {
          swapOnce()
          const result = await outcome(files.mkdir('real/made/deeper'))
          // Made inside, or refused because the path now leads out. Never made outside (the rule checked after each test).
          if (result === 'ok') expect(fs.statSync(inside('moved', 'made', 'deeper')).isDirectory()).toBe(true)
          else expect(result).toBe('error:outside-workspace')
        })

        it('a write that has to make its folders makes them inside', async () => {
          swapOnce()
          const result = await outcome(files.putDoc('real/new/folders/planted.md', 'x'))
          if (result === 'ok') expect(text('moved', 'new', 'folders', 'planted.md')).toBe('x')
          else expect(result).toBe('error:outside-workspace')
        })

        it('nothing lands outside while a folder is swapped back and forth under every kind of write', async () => {
          // Writes run on worker threads; this thread swaps `real` between the folder and a link out under them.
          // The outside folder is given the same names, so a redirected write would overwrite or remove something.
          for (const name of ['a.txt', 'w0.md', 'w1.bin', 'log.txt', 'copied.txt']) fs.writeFileSync(path.join(space.outside, name), `outside ${name}`)
          fs.mkdirSync(path.join(space.outside, 'made'))
          fs.mkdirSync(path.join(space.outside, 'deep'))
          fs.writeFileSync(path.join(space.outside, 'deep', 'b.txt'), 'outside b')
          outsideBefore = snapshot(space.outside)
          const real = inside('real')
          const parked = inside('parked')
          const seen = new Set<string>()
          let isLink = false
          let rounds = 0
          const deadline = Date.now() + 600
          while (Date.now() < deadline) {
            rounds++
            const writes = [
              files.putDoc('real/w0.md', 'x'.repeat(2000)),
              files.write('real/w1.bin', stream('y'.repeat(2000))),
              files.append('real/log.txt', 'line\n'),
              files.mkdir('real/made/deeper'),
              files.copyHostFile(space.hostFile, 'real/copied.txt'),
              files.delete('real/a.txt'),
              files.delete('real/deep', { recursive: true }),
              files.putDoc('real/new/planted.md', 'x', { overwrite: false }),
              files.write('real/a.txt', stream('again')),
            ].map((write) => outcome(write))
            let done = false
            const all = Promise.all(writes).finally(() => {
              done = true
            })
            for (let swaps = 0; !done && swaps < 200; swaps++) {
              // A write that finds `real` missing makes it, as it should: whatever sits at the name is cleared first.
              if (isLink) {
                fs.rmSync(real, { recursive: true, force: true })
                fs.renameSync(parked, real)
              } else {
                fs.renameSync(real, parked)
                try {
                  fs.symlinkSync('../outside', real)
                } catch {
                  fs.rmSync(real, { recursive: true, force: true })
                  fs.symlinkSync('../outside', real)
                }
              }
              isLink = !isLink
              if (swaps % 4 === 3) await new Promise((resolve) => setImmediate(resolve))
              // Checked while the writes are still in flight, not only at the end.
              if (swaps % 16 === 15) expect(snapshot(space.outside)).toBe(outsideBefore)
            }
            for (const result of await all) seen.add(result)
            expect(snapshot(space.outside)).toBe(outsideBefore)
          }
          expect(rounds).toBeGreaterThan(3)
          for (const result of seen) {
            expect(['ok', 'error:outside-workspace', 'error:not-found', 'error:already-exists', 'error:not-a-directory', 'error:not-empty']).toContain(result)
          }
        })
      })

      describe('a file that appears whole or not at all', () => {
        it('keeps the mode of the file it replaces, and applies a mode that is asked for', async () => {
          fs.writeFileSync(inside('real', 'private.txt'), 'old', { mode: 0o600 })
          fs.chmodSync(inside('real', 'private.txt'), 0o600)
          await files.putDoc('real/private.txt', 'new')
          expect(fs.statSync(inside('real', 'private.txt')).mode & 0o777).toBe(0o600)
          await files.putDoc('real/private.txt', 'newer', { mode: 0o666 })
          expect(fs.statSync(inside('real', 'private.txt')).mode & 0o777).toBe(0o666)
          await files.write('real/fresh.txt', stream('x'), { mode: 0o640 })
          expect(fs.statSync(inside('real', 'fresh.txt')).mode & 0o777).toBe(0o640)
          expect(text('real', 'private.txt')).toBe('newer')
        })

        it('leaves the previous file intact, and no staged file behind, when the source fails part way', async () => {
          let sent = 0
          const failing = new ReadableStream<Uint8Array>({
            pull(controller) {
              if (sent++ < 3) controller.enqueue(new TextEncoder().encode('partial '))
              else controller.error(new Error('upload dropped'))
            },
          })
          await expect(files.write('real/a.txt', failing)).rejects.toThrow('upload dropped')
          expect(text('real', 'a.txt')).toBe('inside')
          expect(strayTempFiles(space.root)).toEqual([])
        })

        it('ends the source when the destination is refused', async () => {
          let cancelled = false
          const body = new ReadableStream<Uint8Array>({
            pull(controller) {
              controller.enqueue(new Uint8Array(10))
            },
            cancel() {
              cancelled = true
            },
          })
          expect(await outcome(files.write('folder-link-out/x.bin', body))).toBe('error:outside-workspace')
          await vi.waitFor(() => expect(cancelled).toBe(true))
        })

        it('a create-only write refuses a name that is taken, and exactly one of many racing for a name wins', async () => {
          expect(await outcome(files.putDoc('real/a.txt', 'x', { overwrite: false }))).toBe('error:already-exists')
          expect(text('real', 'a.txt')).toBe('inside')
          const results = await Promise.all(
            Array.from({ length: 24 }, (_, i) => outcome(files.putDoc('real/contested.txt', `writer ${i} `.repeat(500), { overwrite: false }))),
          )
          expect(results.filter((result) => result === 'ok')).toHaveLength(1)
          expect(results.filter((result) => result === 'error:already-exists')).toHaveLength(23)
          const winner = results.indexOf('ok')
          // The whole of one writer's content: never empty, never a mix.
          expect(text('real', 'contested.txt')).toBe(`writer ${winner} `.repeat(500))
          expect(strayTempFiles(space.root)).toEqual([])
        })

        it('many writers to one name leave one writer\'s whole content', async () => {
          await Promise.all(Array.from({ length: 40 }, (_, i) => files.putDoc('real/shared.md', `${i}`.padStart(3, '0').repeat(3000))))
          const content = text('real', 'shared.md')
          expect(content).toHaveLength(9000)
          expect(new Set(content.match(/.{3}/g))).toHaveProperty('size', 1)
          expect(strayTempFiles(space.root)).toEqual([])
        })

        it('writes a large body from many small chunks exactly', async () => {
          const parts = Array.from({ length: 4000 }, (_, i) => `line ${i} ${'z'.repeat(700)}\n`)
          expect(await files.write('real/large.log', stream(...parts))).toEqual({ size: parts.join('').length })
          expect(text('real', 'large.log')).toBe(parts.join(''))
        })

        it('writes names as long as a filesystem allows, and odd ones', async () => {
          const names = [`${'n'.repeat(251)}.txt`, 'with space.md', 'déjà vu.md', '🙂.txt', '.hidden', 'a.b.c']
          for (const name of names) {
            await files.putDoc(`real/${name}`, name)
            expect(await files.write(`uploads/${name}`, stream(name))).toEqual({ size: Buffer.byteLength(name) })
            await files.append(`logs/${name}`, name)
          }
          for (const name of names) expect(Buffer.from((await files.getDoc(`real/${name}`))!).toString()).toBe(name)
          expect(strayTempFiles(space.root)).toEqual([])
        })

        it('flushes when asked, and when it is a document', async () => {
          await files.write('real/flushed.bin', stream('x'), { flush: true })
          await files.putDoc('real/doc.md', 'x')
          expect(text('real', 'flushed.bin')).toBe('x')
        })
      })

      describe('the publish hooks', () => {
        it('publishes under the caller\'s lock, after the content is written, and tells the hook where', async () => {
          let held = false
          const lock = async (fn: () => Promise<void>): Promise<void> => {
            held = true
            try {
              await fn()
            } finally {
              held = false
            }
          }
          const seen: string[] = []
          await files.write('real/locked.txt', stream('x'), {
            lock,
            beforePublish: async (destination) => {
              expect(held).toBe(true)
              expect(fs.existsSync(destination)).toBe(false)
              // Written, staged beside the name, not yet published.
              expect(strayTempFiles(space.root)).toHaveLength(1)
              seen.push(destination)
            },
          })
          expect(seen).toEqual([inside('real', 'locked.txt')])
          expect(text('real', 'locked.txt')).toBe('x')
        })

        it('a hook that refuses stops the publish, and the staged file is removed under the lock', async () => {
          let held = false
          const removedWhileHeld: boolean[] = []
          const { calls } = await workspaceConfinement()
          const unlinkAt = calls!.unlinkAt.bind(calls)
          vi.spyOn(calls!, 'unlinkAt').mockImplementation(async (dirFd, name, options) => {
            if (name.endsWith('.tmp')) removedWhileHeld.push(held)
            return unlinkAt(dirFd, name, options)
          })
          const lock = async (fn: () => Promise<void>): Promise<void> => {
            held = true
            try {
              await fn()
            } finally {
              held = false
            }
          }
          await expect(
            files.write('real/refused.txt', stream('x'), {
              lock,
              beforePublish: async () => {
                throw new Error('refused')
              },
            }),
          ).rejects.toThrow('refused')
          expect(removedWhileHeld).toEqual([true])
          expect(fs.existsSync(inside('real', 'refused.txt'))).toBe(false)
          expect(strayTempFiles(space.root)).toEqual([])
        })

        it('never publishes a link that took the staged file\'s name, and keeps the file it would replace', async () => {
          const write = files.write('real/a.txt', stream('new'), {
            lock: (fn) => fn(),
            beforePublish: async () => {
              const [staged] = strayTempFiles(space.root)
              if (!staged) throw new Error('expected a staged file')
              fs.rmSync(staged)
              fs.symlinkSync(path.join(space.outside, 'secret.txt'), staged)
            },
          })
          expect(await outcome(write)).toBe('error:not-found')
          expect(text('real', 'a.txt')).toBe('inside')
        })

        it('never removes a file moved onto the staged name when the write fails', async () => {
          let staged = ''
          const other = inside('someone-elses.txt')
          fs.writeFileSync(other, 'someone else\'s file')
          const write = files.write('real/a.txt', stream('new'), {
            lock: (fn) => fn(),
            beforePublish: async () => {
              ;[staged = ''] = strayTempFiles(space.root)
              // A file that already exists is moved onto the name, so it is a different file by any measure.
              // (Removing the staged file and creating another can hand the new one the old one's identity.)
              fs.renameSync(other, staged)
              throw new Error('refused')
            },
          })
          await expect(write).rejects.toThrow('refused')
          expect(fs.readFileSync(staged, 'utf8')).toBe('someone else\'s file')
          expect(text('real', 'a.txt')).toBe('inside')
        })
      })

      describe('folders', () => {
        it('a missing folder is made for a write, and not when the caller forbids it', async () => {
          expect(await outcome(files.write('gone/x.txt', stream('x'), { confined: true, existingParent: true }))).toBe('error:not-found')
          expect(fs.existsSync(inside('gone'))).toBe(false)
          await files.write('gone/x.txt', stream('x'), { confined: true })
          expect(text('gone', 'x.txt')).toBe('x')
        })

        it('a file where a folder should be is "a file is in the way", for every write', async () => {
          expect(await outcome(files.putDoc('real/a.txt/below.md', 'x'))).toBe('error:not-a-directory')
          expect(await outcome(files.write('real/a.txt/below/deeper.bin', stream('x')))).toBe('error:not-a-directory')
          expect(await outcome(files.append('real/a.txt/below.log', 'x'))).toBe('error:not-a-directory')
          expect(await outcome(files.mkdir('real/a.txt'))).toBe('error:not-a-directory')
          expect(await outcome(files.mkdir('real/a.txt/below'))).toBe('error:not-a-directory')
          expect(await outcome(files.copyHostFile(space.hostFile, 'real/a.txt/below.txt'))).toBe('error:not-a-directory')
          expect(text('real', 'a.txt')).toBe('inside')
        })

        it('a folder where a file should be is "not a file"', async () => {
          expect(await outcome(files.putDoc('real', 'x'))).toBe('error:not-a-file')
          expect(await outcome(files.write('real/deep', stream('x')))).toBe('error:not-a-file')
          expect(await outcome(files.append('real', 'x'))).toBe('error:not-a-file')
          expect(text('real', 'deep', 'b.txt')).toBe('deep inside')
          expect(strayTempFiles(space.root)).toEqual([])
        })

        it('making a folder that is there is fine, at any depth, and many at once make it once', async () => {
          await files.mkdir('real')
          await files.mkdir('real/deep')
          await Promise.all(Array.from({ length: 30 }, () => files.mkdir('x/y/z')))
          await Promise.all(Array.from({ length: 30 }, (_, i) => files.putDoc(`p/q/r/f${i}.md`, `${i}`)))
          expect(fs.statSync(inside('x', 'y', 'z')).isDirectory()).toBe(true)
          expect(fs.readdirSync(inside('p', 'q', 'r'))).toHaveLength(30)
        })

        it('a write with exactRoot refuses a root that resolves somewhere else', async () => {
          const alias = path.join(space.base, 'alias')
          fs.symlinkSync(space.root, alias)
          const viaAlias = new LocalFileOps(() => alias)
          expect(await outcome(viaAlias.write('x.txt', stream('x'), { confined: true, exactRoot: true }))).toBe('error:not-found')
          expect(fs.existsSync(inside('x.txt'))).toBe(false)
          // Without the option the root's own name is ours and is followed.
          await viaAlias.write('x.txt', stream('x'))
          expect(text('x.txt')).toBe('x')
        })
      })

      describe('delete', () => {
        it('needs recursive for a folder, and treats an entry that is gone as done', async () => {
          expect(await outcome(files.delete('real'))).toBe('error:not-a-file')
          expect(await outcome(files.delete('real/deep'))).toBe('error:not-a-file')
          expect(await outcome(files.delete('missing'))).toBe('ok')
          expect(await outcome(files.delete('missing/below/deeper', { recursive: true }))).toBe('ok')
          expect(await outcome(files.delete('real/a.txt/below'))).toBe('ok')
          expect(await outcome(files.delete('dangling-link/below'))).toBe('ok')
          expect(fs.existsSync(inside('real', 'deep', 'b.txt'))).toBe(true)
        })

        it('removes a deep, wide tree entirely', async () => {
          let made = 0
          const grow = (dir: string, depth: number): void => {
            fs.mkdirSync(dir, { recursive: true })
            for (let i = 0; i < 12; i++) {
              fs.writeFileSync(path.join(dir, `f${i}.txt`), 'x')
              made++
            }
            if (depth > 0) for (let i = 0; i < 3; i++) grow(path.join(dir, `d${i}`), depth - 1)
          }
          grow(inside('tree'), 4)
          expect(made).toBeGreaterThan(1000)
          await files.delete('tree', { recursive: true })
          expect(fs.existsSync(inside('tree'))).toBe(false)
        })

        it('has made its last call by the time a failed recursive delete returns', async () => {
          // A folder's number goes to the next folder opened as soon as it is closed. A removal still
          // waiting its turn when the delete gives up would then remove from that folder instead.
          const { calls } = await workspaceConfinement()
          const other = path.join(space.base, 'other')
          fs.mkdirSync(inside('victim'))
          fs.mkdirSync(other)
          for (let i = 0; i < 400; i++) {
            fs.writeFileSync(inside('victim', `f${i}`), '')
            fs.writeFileSync(path.join(other, `f${i}`), 'keep')
          }
          const unlinkAt = calls!.unlinkAt.bind(calls)
          let refusedOne = false
          vi.spyOn(calls!, 'unlinkAt').mockImplementation((dirFd, name, options) => {
            if (refusedOne) return unlinkAt(dirFd, name, options)
            refusedOne = true
            return Promise.reject(new NativeCallError('unlinkat', 'EACCES', 13))
          })
          const seen: string[] = []
          calls!.observe((call) => seen.push(call))
          let reused: number | undefined
          try {
            await expect(files.delete('victim', { recursive: true })).rejects.toThrow()
            // What any other request would do at this moment: open a folder, and get the lowest free number.
            reused = fs.openSync(other, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY)
            const madeByThen = seen.length
            await new Promise((resolve) => setTimeout(resolve, 300))
            expect(seen.length).toBe(madeByThen)
          } finally {
            calls!.observe(null)
            if (reused !== undefined) fs.closeSync(reused)
          }
          expect(fs.readdirSync(other)).toHaveLength(400)
        })

        it('removes a tree 150 folders deep', async () => {
          let dir = inside('chain')
          for (let i = 0; i < 150; i++) dir = path.join(dir, 'd')
          fs.mkdirSync(dir, { recursive: true })
          fs.writeFileSync(path.join(dir, 'bottom.txt'), 'x')
          await files.delete('chain', { recursive: true })
          expect(fs.existsSync(inside('chain'))).toBe(false)
        })

        it.skipIf(process.getuid?.() === 0)('reports a folder it may not empty, and removes nothing outside it', async () => {
          fs.mkdirSync(inside('locked', 'inner'), { recursive: true })
          fs.writeFileSync(inside('locked', 'inner', 'x.txt'), 'x')
          fs.chmodSync(inside('locked', 'inner'), 0o500)
          try {
            expect(await outcome(files.delete('locked', { recursive: true }))).toBe('error:not-accessible')
            expect(fs.existsSync(inside('locked', 'inner', 'x.txt'))).toBe(true)
          } finally {
            fs.chmodSync(inside('locked', 'inner'), 0o700)
          }
        })
      })

      describe('append', () => {
        it('keeps every append whole when many arrive at once', async () => {
          const lines = Array.from({ length: 60 }, (_, i) => `${String(i).padStart(3, '0')}:${'a'.repeat(5000)}\n`)
          await Promise.all(lines.map((line) => files.append('logs/busy.log', line)))
          const written = text('logs', 'busy.log').split('\n').filter(Boolean)
          expect(written).toHaveLength(60)
          expect(written.map((line) => `${line}\n`).sort()).toEqual([...lines].sort())
        })

        it('is not made to a named pipe that something is reading', async () => {
          // With a reader the pipe opens for writing: only the look at what was opened stops the write.
          execFileSync('mkfifo', [inside('real', 'pipe')])
          const reader = fs.openSync(inside('real', 'pipe'), fs.constants.O_RDONLY | fs.constants.O_NONBLOCK)
          try {
            expect(await outcome(files.append('real/pipe', 'into the pipe'))).toBe('error:not-a-file')
            const buffer = Buffer.alloc(32)
            let read = 0
            try {
              read = fs.readSync(reader, buffer)
            } catch {
              // Nothing to read: that is the point.
            }
            expect(read).toBe(0)
          } finally {
            fs.closeSync(reader)
          }
        })

        it('does not wait on a named pipe nobody is reading', async () => {
          execFileSync('mkfifo', [inside('real', 'pipe')])
          const within = Promise.race([outcome(files.append('real/pipe', 'x')), new Promise<string>((resolve) => setTimeout(() => resolve('hung'), 2000))])
          expect(await within).toBe('error:not-a-file')
        })
      })

      describe('copyHostFile', () => {
        it('keeps the mode of the file it copies, whatever the umask', async () => {
          for (const mode of [0o600, 0o644, 0o755, 0o777]) {
            const source = path.join(space.base, `source-${mode.toString(8)}`)
            fs.writeFileSync(source, 'x')
            fs.chmodSync(source, mode)
            await files.copyHostFile(source, `real/copied-${mode.toString(8)}`)
            expect(fs.statSync(inside('real', `copied-${mode.toString(8)}`)).mode & 0o777).toBe(mode)
          }
        })

        it('copies a large file exactly, and replaces a file that is there', async () => {
          const bytes = Buffer.from(Array.from({ length: 3_300_000 }, (_, i) => i % 251))
          const source = path.join(space.base, 'large-source.bin')
          fs.writeFileSync(source, bytes)
          await files.copyHostFile(source, 'real/a.txt')
          expect(fs.readFileSync(inside('real', 'a.txt')).equals(bytes)).toBe(true)
        })

        it('reports a source that is not there', async () => {
          expect(await outcome(files.copyHostFile(path.join(space.base, 'no-such-source'), 'real/x.txt'))).toBe('error:not-found')
          expect(fs.existsSync(inside('real', 'x.txt'))).toBe(false)
        })
      })

      describe('copyHostFiles', () => {
        const sources = (count: number): Array<{ hostPath: string; name: string }> =>
          Array.from({ length: count }, (_, i) => {
            const hostPath = path.join(space.base, `bulk-${i}.txt`)
            fs.writeFileSync(hostPath, `bulk ${i}`)
            fs.chmodSync(hostPath, i % 2 === 0 ? 0o644 : 0o755)
            return { hostPath, name: `f${i}.txt` }
          })

        it('makes the folder and copies every file into it, with its mode', async () => {
          await files.copyHostFiles('imported/skill', sources(40))
          expect(fs.readdirSync(inside('imported', 'skill'))).toHaveLength(40)
          for (let i = 0; i < 40; i++) {
            expect(text('imported', 'skill', `f${i}.txt`)).toBe(`bulk ${i}`)
            expect(fs.statSync(inside('imported', 'skill', `f${i}.txt`)).mode & 0o777).toBe(i % 2 === 0 ? 0o644 : 0o755)
          }
        })

        it('makes the folder even when there is nothing to copy, and the workspace when it is the first write', async () => {
          await files.copyHostFiles('empty/folder', [])
          expect(fs.statSync(inside('empty', 'folder')).isDirectory()).toBe(true)
          const root = path.join(space.base, 'fresh', 'workspace')
          await new LocalFileOps(() => root).copyHostFiles('', sources(2))
          expect(fs.readdirSync(root).sort()).toEqual(['f0.txt', 'f1.txt'])
        })

        it('finds the folder once for all of the files', async () => {
          const { calls } = await workspaceConfinement()
          const seen: string[] = []
          calls!.observe((call) => seen.push(call))
          try {
            await files.mkdir('imported')
            seen.length = 0
            await files.copyHostFiles('imported', sources(25))
          } finally {
            calls!.observe(null)
          }
          // One open of the folder (more on the walk tier, one per folder on the way), one create per file.
          const opens = seen.filter((call) => call === 'openat' || call === 'openat2').length
          expect(opens).toBeLessThanOrEqual(25 + 2)
        })

        it('is refused below a folder that leads out, and copies nothing', async () => {
          expect(await outcome(files.copyHostFiles('folder-link-out', sources(3)))).toBe('error:outside-workspace')
          expect(await outcome(files.copyHostFiles('folder-link-out/new', sources(3)))).toBe('error:outside-workspace')
          expect(await outcome(files.copyHostFiles('real/nested-folder-link-out/x/y', sources(3)))).toBe('error:outside-workspace')
        })

        it('replaces a link at a file\'s name instead of copying through it', async () => {
          fs.symlinkSync('../../outside/secret.txt', inside('real', 'f0.txt'))
          await files.copyHostFiles('real', sources(1))
          expect(fs.lstatSync(inside('real', 'f0.txt')).isFile()).toBe(true)
          expect(text('real', 'f0.txt')).toBe('bulk 0')
        })

        it('lands in the folder it found when that folder is swapped for a link out', async () => {
          let done = false
          setHeldFolderHookForTests(() => {
            if (done) return
            done = true
            fs.renameSync(inside('real'), inside('moved'))
            fs.symlinkSync('../outside', inside('real'))
          })
          await files.copyHostFiles('real', sources(5))
          expect(fs.readdirSync(inside('moved')).filter((name) => name.startsWith('f'))).toHaveLength(5)
        })

        it('takes single names only', async () => {
          for (const name of ['', '.', '..', 'a/b', '../x']) {
            expect(await outcome(files.copyHostFiles('real', [{ hostPath: space.hostFile, name }]))).toBe('error:invalid-path')
          }
          expect(await outcome(files.copyHostFiles('real/a.txt', sources(1)))).toBe('error:not-a-directory')
        })

        it('has made its last call by the time a failed copy returns, and starts no copy after the failure', async () => {
          const { calls } = await workspaceConfinement()
          const other = path.join(space.base, 'other')
          fs.mkdirSync(other)
          fs.writeFileSync(path.join(other, 'f5.txt'), 'keep')
          // A folder with something in it sits at the first file's name: it cannot be replaced, so that copy fails.
          fs.mkdirSync(inside('imported', 'f0.txt'), { recursive: true })
          fs.writeFileSync(inside('imported', 'f0.txt', 'in-the-way'), '')
          const entries = sources(200)
          const seen: string[] = []
          calls!.observe((call) => seen.push(call))
          let reused: number | undefined
          try {
            await expect(files.copyHostFiles('imported', entries)).rejects.toThrow()
            reused = fs.openSync(other, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY)
            const madeByThen = seen.length
            await new Promise((resolve) => setTimeout(resolve, 300))
            expect(seen.length).toBe(madeByThen)
          } finally {
            calls!.observe(null)
            if (reused !== undefined) fs.closeSync(reused)
          }
          expect(fs.readdirSync(other)).toEqual(['f5.txt'])
          expect(fs.readFileSync(path.join(other, 'f5.txt'), 'utf8')).toBe('keep')
          // The copies already under way finish; the ones still waiting their turn are not started.
          expect(fs.readdirSync(inside('imported')).length).toBeLessThan(40)
        })
      })

      describe('storage that fails', () => {
        it.each(['EIO', 'ENOSPC', 'EROFS', 'EMFILE'])('%s is thrown by every write, and a delete never calls it "already gone"', async (code) => {
          await files.getDoc('real/a.txt')
          const { calls } = await workspaceConfinement()
          const failed = (): Promise<never> => Promise.reject(new NativeCallError('openat', code, 5))
          vi.spyOn(calls!, 'openBeneathKernel').mockImplementation(failed)
          vi.spyOn(calls!, 'openAt').mockImplementation(failed)
          if (calls!.statAt) vi.spyOn(calls as unknown as { statAt: () => Promise<never> }, 'statAt').mockImplementation(failed)
          await expect(files.putDoc('real/x.md', 'x')).rejects.toMatchObject({ code })
          await expect(files.write('real/x.bin', stream('x'))).rejects.toMatchObject({ code })
          await expect(files.append('real/x.log', 'x')).rejects.toMatchObject({ code })
          await expect(files.mkdir('real/made')).rejects.toMatchObject({ code })
          await expect(files.delete('real/a.txt')).rejects.toMatchObject({ code })
          await expect(files.delete('real', { recursive: true })).rejects.toMatchObject({ code })
          await expect(files.copyHostFile(space.hostFile, 'real/x.txt')).rejects.toMatchObject({ code })
          vi.restoreAllMocks()
          expect(text('real', 'a.txt')).toBe('inside')
        })

        it('a create-only write does not overwrite a writer that takes the name at the last moment', async () => {
          // The race is at the claim: another writer creates the name, empty, just before this write claims it.
          // Empty, so a cleanup that mistook it for this write's own claim would remove it.
          const { calls } = await workspaceConfinement()
          const openAt = calls!.openAt.bind(calls)
          vi.spyOn(calls!, 'openAt').mockImplementation(async (dirFd, name, flags, mode) => {
            if (name === 'race.txt' && flags & fs.constants.O_EXCL) fs.writeFileSync(inside('real', 'race.txt'), '')
            return openAt(dirFd, name, flags, mode)
          })
          expect(await outcome(files.write('real/race.txt', stream('new'), { overwrite: false }))).toBe('error:already-exists')
          vi.restoreAllMocks()
          expect(text('real', 'race.txt')).toBe('')
          expect(strayTempFiles(space.root)).toEqual([])
        })

        it.each([
          ['removes its own empty claim', '', false],
          ['keeps a claim another writer has filled', 'someone else wrote this', true],
        ])('a create-only write whose publish fails %s', async (_case, racing, kept) => {
          const { calls } = await workspaceConfinement()
          vi.spyOn(calls!, 'renameAt').mockImplementation(async () => {
            expect(text('real', 'claimed.txt')).toBe('')
            if (racing) fs.writeFileSync(inside('real', 'claimed.txt'), racing)
            throw new NativeCallError('renameat', 'EIO', 5)
          })
          await expect(files.write('real/claimed.txt', stream('new'), { overwrite: false })).rejects.toMatchObject({ code: 'EIO' })
          vi.restoreAllMocks()
          expect(fs.existsSync(inside('real', 'claimed.txt'))).toBe(kept)
          if (kept) expect(text('real', 'claimed.txt')).toBe(racing)
          expect(strayTempFiles(space.root)).toEqual([])
        })

        it('a write that cannot rename its staged file into place removes the staged file', async () => {
          const { calls } = await workspaceConfinement()
          vi.spyOn(calls!, 'renameAt').mockRejectedValue(new NativeCallError('renameat', 'EIO', 5))
          await expect(files.putDoc('real/a.txt', 'new')).rejects.toMatchObject({ code: 'EIO' })
          await expect(files.putDoc('real/claimed.txt', 'new', { overwrite: false })).rejects.toMatchObject({ code: 'EIO' })
          vi.restoreAllMocks()
          expect(text('real', 'a.txt')).toBe('inside')
          // Neither the staged file nor the empty claim of the create-only write is left.
          expect(fs.existsSync(inside('real', 'claimed.txt'))).toBe(false)
          expect(strayTempFiles(space.root)).toEqual([])
        })
      })

      describe('a workspace deleted and made again', () => {
        it('is written to where it is now', async () => {
          await files.putDoc('real/first.md', 'first')
          fs.rmSync(space.root, { recursive: true })
          await files.putDoc('real/second.md', 'second')
          await files.append('real/log.txt', 'x')
          await files.mkdir('made')
          expect(text('real', 'second.md')).toBe('second')
          expect(text('real', 'log.txt')).toBe('x')
          expect(fs.existsSync(inside('real', 'first.md'))).toBe(false)
        })
      })

      describe('leaks', () => {
        it('leaves no file open and no staged file after writes that succeed, fail or are refused', async () => {
          await files.getDoc('real/a.txt')
          await settle()
          const before = openFdCount()
          for (let round = 0; round < 15; round++) {
            await files.putDoc(`real/doc-${round}.md`, 'x')
            await files.write(`a/b/c/${round}.bin`, stream('x', 'y'))
            await files.append('logs/x.log', 'x')
            await files.mkdir(`made/${round}/deep`)
            await files.copyHostFile(space.hostFile, `real/copied-${round}.txt`)
            await files.delete(`real/doc-${round}.md`)
            await files.delete(`made/${round}`, { recursive: true })
            await outcome(files.putDoc('folder-link-out/x.md', 'x'))
            await outcome(files.write('folder-link-out/new/x.bin', stream('x')))
            await outcome(files.append('file-link-out', 'x'))
            await outcome(files.mkdir('folder-link-out/made'))
            await outcome(files.delete('folder-link-out/secret.txt'))
            await outcome(files.copyHostFile(space.hostFile, 'folder-link-out/x.txt'))
            await outcome(files.copyHostFile(path.join(space.base, 'no-such-source'), 'real/x.txt'))
            await outcome(files.putDoc('real', 'x'))
            await outcome(files.putDoc('real/a.txt', 'x', { overwrite: false }))
            await outcome(files.putDoc('real/a.txt/below.md', 'x'))
            await outcome(files.delete('real'))
            await outcome(files.write('gone/x.txt', stream('x'), { existingParent: true }))
            await files
              .write(
                'real/a.txt',
                new ReadableStream<Uint8Array>({
                  start(controller) {
                    controller.error(new Error('dropped'))
                  },
                }),
              )
              .catch(() => {})
          }
          await settle()
          expect(openFdCount()).toBe(before)
          expect(strayTempFiles(space.root)).toEqual([])
        })
      })
    })
  }
})
