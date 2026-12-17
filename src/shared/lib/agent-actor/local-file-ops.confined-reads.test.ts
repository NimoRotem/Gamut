/**
 * Reads of a workspace an agent has tampered with. The agent owns the
 * workspace folder and runs while the host reads it, so every case here
 * starts from links planted the way a container can plant them, and some
 * swap a folder for a link while a read is in flight.
 *
 * Each case runs on every confinement tier this machine has: `kernel`, where
 * the kernel refuses a path that leaves the workspace, and `walk`, the
 * folder-by-folder fallback for older systems, forced.
 */
import fs from 'fs'
import os from 'os'
import path from 'path'
import { execFileSync } from 'child_process'
import { syncBuiltinESMExports } from 'module'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { LocalFileOps } from './local-file-ops'
import { describeFileOpsContract } from './testing/file-ops-contract'
import { readAllBytes } from './testing/in-memory-file-ops'
import { WorkspaceFileError } from './workspace-path'
import { forceWorkspaceConfinementTierForTests, NativeCallError, workspaceConfinement, type ConfinementTier } from '@shared/lib/workspace-confinement'
import { releaseAllHeldRootsForTests } from '@shared/lib/workspace-confinement/held-roots'
import { setWalkStepHookForTests } from '@shared/lib/workspace-confinement/open-beneath'

const supported = process.platform === 'linux' || process.platform === 'darwin'
const SECRET = 'TOP-SECRET-OUTSIDE'

const decode = (bytes: Uint8Array | null): string | null => (bytes ? Buffer.from(bytes).toString() : null)
const openFdCount = (): number => fs.readdirSync(process.platform === 'linux' ? '/proc/self/fd' : '/dev/fd').length
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 20))

/** The error code a call fails with, or what it answered. */
async function outcome<T>(call: Promise<T>): Promise<T | string> {
  try {
    return await call
  } catch (error) {
    if (error instanceof WorkspaceFileError) return `error:${error.code}`
    throw error
  }
}

async function readText(files: LocalFileOps, workspacePath: string): Promise<string> {
  return Buffer.from(await readAllBytes(await files.read(workspacePath))).toString()
}

interface Planted {
  base: string
  root: string
  outside: string
  files: LocalFileOps
}

/** A workspace, a folder outside it holding a secret, and one of every kind of link between them. */
function plant(): Planted {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'confined-reads-')))
  const root = path.join(base, 'workspace')
  const outside = path.join(base, 'outside')
  fs.mkdirSync(path.join(root, 'real', 'deep'), { recursive: true })
  fs.mkdirSync(outside)
  fs.writeFileSync(path.join(root, 'real', 'a.txt'), 'inside')
  fs.writeFileSync(path.join(root, 'real', 'deep', 'b.txt'), 'deep inside')
  fs.writeFileSync(path.join(outside, 'secret.txt'), SECRET)
  fs.mkdirSync(path.join(outside, 'folder'))
  fs.writeFileSync(path.join(outside, 'folder', 'also-secret.txt'), SECRET)
  // Links that stay inside.
  fs.symlinkSync('real/a.txt', path.join(root, 'file-link-inside'))
  fs.symlinkSync('real', path.join(root, 'folder-link-inside'))
  fs.symlinkSync('../a.txt', path.join(root, 'real', 'deep', 'up-link-inside'))
  // Links that lead out, every way one can.
  fs.symlinkSync('../outside/secret.txt', path.join(root, 'file-link-out'))
  fs.symlinkSync('../outside', path.join(root, 'folder-link-out'))
  fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(root, 'absolute-link-out'))
  fs.symlinkSync(outside, path.join(root, 'absolute-folder-link-out'))
  fs.symlinkSync('real/../../outside/secret.txt', path.join(root, 'dotdot-link-out'))
  fs.symlinkSync('folder-link-out/secret.txt', path.join(root, 'chained-link-out'))
  fs.symlinkSync('../../outside', path.join(root, 'real', 'nested-folder-link-out'))
  // Links that lead nowhere.
  fs.symlinkSync('missing-target', path.join(root, 'dangling-link'))
  fs.symlinkSync('loop-b', path.join(root, 'loop-a'))
  fs.symlinkSync('loop-a', path.join(root, 'loop-b'))
  return { base, root, outside, files: new LocalFileOps(() => root) }
}

/** Every path that reaches the secret file through a link, and every one that reaches a folder outside. */
const FILE_ESCAPES = [
  'file-link-out',
  'absolute-link-out',
  'dotdot-link-out',
  'chained-link-out',
  'folder-link-out/secret.txt',
  'absolute-folder-link-out/secret.txt',
  'real/nested-folder-link-out/secret.txt',
  'folder-link-inside/nested-folder-link-out/secret.txt',
  'folder-link-out/folder/also-secret.txt',
]
const FOLDER_ESCAPES = ['folder-link-out', 'absolute-folder-link-out', 'real/nested-folder-link-out', 'folder-link-out/folder']

describe.skipIf(!supported)('LocalFileOps reads of a tampered workspace', () => {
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

      beforeEach((context) => {
        if (tier === 'kernel' && machineTier !== 'kernel') context.skip()
        forceWorkspaceConfinementTierForTests(tier, { withoutShortcuts: way.withoutShortcuts })
        space = plant()
        files = space.files
      })

      afterEach(() => {
        setWalkStepHookForTests(null)
        forceWorkspaceConfinementTierForTests(null)
        releaseAllHeldRootsForTests()
        if (space) fs.rmSync(space.base, { recursive: true, force: true })
      })

      it('runs on the tier it says it does', async () => {
        expect((await workspaceConfinement()).tier).toBe(tier)
      })

      describe('plain paths', () => {
        it('reads, stats, lists and resolves as it always did', async () => {
          expect(decode(await files.getDoc('real/a.txt'))).toBe('inside')
          expect(await readText(files, 'real/deep/b.txt')).toBe('deep inside')
          expect(await files.stat('real/a.txt')).toMatchObject({ kind: 'file', size: 6 })
          expect(await files.stat('real')).toMatchObject({ kind: 'directory' })
          expect((await files.list('real')).map((entry) => entry.name).sort()).toEqual(['a.txt', 'deep'])
          expect(await files.resolve('real/deep/b.txt')).toBe('real/deep/b.txt')
          expect(await files.resolve('')).toBe('')
        })

        it('resolves a file that was replaced between its open and the look at where it is', async () => {
          const { calls } = (await workspaceConfinement()) as { calls: { pathOf: (fd: number) => Promise<string> } }
          const pathOf = vi.spyOn(calls, 'pathOf')
          try {
            // Once first, so the workspace root is already held when the open files are counted.
            expect(await files.resolve('real/a.txt')).toBe('real/a.txt')
            const before = openFdCount()
            // The first look finds the opened file without a location, as a file renamed over is.
            pathOf.mockRejectedValueOnce(new NativeCallError('pathOf', 'ENOENT', 0))
            expect(await files.resolve('real/a.txt')).toBe('real/a.txt')
            expect(openFdCount()).toBe(before)
            // Replaced on every look: reported absent, not failed, and nothing left open.
            pathOf.mockRejectedValue(new NativeCallError('pathOf', 'ENOENT', 0))
            expect(await files.resolve('real/a.txt')).toBeNull()
            expect(openFdCount()).toBe(before)
          } finally {
            pathOf.mockRestore()
          }
          expect(await files.resolve('real/a.txt')).toBe('real/a.txt')
        })

        it('resolves a file whose name ends in " (deleted)", the way Linux marks a removed one', async () => {
          fs.mkdirSync(path.join(space.root, 'old (deleted)'))
          fs.writeFileSync(path.join(space.root, 'old (deleted)', 'notes (deleted)'), 'still here')
          expect(await files.resolve('old (deleted)/notes (deleted)')).toBe('old (deleted)/notes (deleted)')
          expect(await files.resolve('old (deleted)')).toBe('old (deleted)')
          expect(decode(await files.getDoc('old (deleted)/notes (deleted)'))).toBe('still here')
        })

        it('accepts the /workspace spelling and a trailing slash', async () => {
          expect(decode(await files.getDoc('/workspace/real/a.txt'))).toBe('inside')
          expect((await files.list('/workspace/real/')).length).toBe(2)
        })
      })

      describe('links that stay inside', () => {
        it('are followed by every read', async () => {
          expect(decode(await files.getDoc('file-link-inside'))).toBe('inside')
          expect(decode(await files.getDoc('folder-link-inside/a.txt'))).toBe('inside')
          expect(decode(await files.getDoc('real/deep/up-link-inside'))).toBe('inside')
          expect(await readText(files, 'folder-link-inside/deep/b.txt')).toBe('deep inside')
          expect(await files.stat('file-link-inside')).toMatchObject({ kind: 'file', size: 6 })
          expect(await files.stat('folder-link-inside')).toMatchObject({ kind: 'directory' })
          expect((await files.list('folder-link-inside')).map((entry) => entry.name).sort()).toEqual(['a.txt', 'deep'])
          const opened = await files.open('folder-link-inside/a.txt')
          expect(await opened.size()).toBe(6)
          await opened.close()
        })

        it('resolve to where they lead', async () => {
          expect(await files.resolve('file-link-inside')).toBe('real/a.txt')
          expect(await files.resolve('folder-link-inside')).toBe('real')
          expect(await files.resolve('folder-link-inside/deep/b.txt')).toBe('real/deep/b.txt')
          expect(await files.resolve('real/deep/up-link-inside')).toBe('real/a.txt')
        })

        it('are left out of a listing, as every link is', async () => {
          const names = (await files.list('')).map((entry) => entry.name)
          expect(names).toEqual(['real'])
        })
      })

      describe('links that lead out', () => {
        it.each(FILE_ESCAPES)('getDoc answers "nothing there" for %s', async (escape) => {
          expect(await files.getDoc(escape)).toBeNull()
        })

        it.each(FILE_ESCAPES)('stat answers "nothing there" for %s', async (escape) => {
          expect(await files.stat(escape)).toBeNull()
        })

        it.each(FILE_ESCAPES)('read, open and readSized refuse %s as outside-workspace', async (escape) => {
          expect(await outcome(files.read(escape))).toBe('error:outside-workspace')
          expect(await outcome(files.open(escape))).toBe('error:outside-workspace')
          expect(await outcome(files.open(escape, { confined: true }))).toBe('error:outside-workspace')
          expect(await outcome(files.readSized(escape))).toBe('error:outside-workspace')
          expect(await outcome(files.readSized(escape, { range: { start: 0, end: 3 } }))).toBe('error:outside-workspace')
        })

        it.each(FILE_ESCAPES)('resolve refuses %s as outside-workspace', async (escape) => {
          expect(await outcome(files.resolve(escape))).toBe('error:outside-workspace')
        })

        it.each(FOLDER_ESCAPES)('the folder %s is not listed, stat-ed or resolved', async (escape) => {
          expect(await outcome(files.list(escape))).toBe('error:not-found')
          expect(await files.stat(escape)).toBeNull()
          expect(await outcome(files.resolve(escape))).toBe('error:outside-workspace')
        })

        it('an absent name below a folder that leads out is refused, not merely absent', async () => {
          // A link swapped in for a folder escapes for every name below it, there or not.
          expect(await outcome(files.resolve('folder-link-out/not-there.txt'))).toBe('error:outside-workspace')
          expect(await outcome(files.read('folder-link-out/not-there.txt'))).toBe('error:outside-workspace')
          expect(await files.getDoc('folder-link-out/not-there.txt')).toBeNull()
          expect(await files.stat('folder-link-out/not-there.txt')).toBeNull()
        })

        it('an absolute link is refused even when it points back inside', async () => {
          // An agent sees its workspace as /workspace; an absolute link it makes never meant a path on this machine.
          fs.symlinkSync(path.join(space.root, 'real', 'a.txt'), path.join(space.root, 'absolute-link-inside'))
          expect(await files.getDoc('absolute-link-inside')).toBeNull()
          expect(await files.stat('absolute-link-inside')).toBeNull()
          expect(await outcome(files.read('absolute-link-inside'))).toBe('error:outside-workspace')
        })

        it('never hands back the secret, whichever read is asked and however the path is spelled', async () => {
          const spellings = [...FILE_ESCAPES, ...FILE_ESCAPES.map((escape) => `/workspace/${escape}`), ...FILE_ESCAPES.map((escape) => `real/../${escape}`)]
          for (const spelling of spellings) {
            const seen = [
              decode(await files.getDoc(spelling).catch(() => null)),
              await readText(files, spelling).catch(() => ''),
              await files
                .readSized(spelling)
                .then(async ({ stream }) => Buffer.from(await readAllBytes(stream)).toString())
                .catch(() => ''),
            ]
            for (const text of seen) expect(text ?? '', spelling).not.toContain(SECRET)
          }
        })
      })

      describe('links that lead nowhere', () => {
        it('read as absent', async () => {
          for (const dead of ['dangling-link', 'loop-a', 'loop-b', 'dangling-link/below']) {
            expect(await files.getDoc(dead), dead).toBeNull()
            expect(await files.stat(dead), dead).toBeNull()
            expect(await files.resolve(dead), dead).toBeNull()
            expect(await outcome(files.read(dead)), dead).toBe('error:not-found')
            expect(await outcome(files.open(dead)), dead).toBe('error:not-found')
          }
        })
      })

      describe('things that are not files', () => {
        it('a directory is refused by every read of contents', async () => {
          expect(await outcome(files.getDoc('real'))).toBe('error:not-a-file')
          expect(await outcome(files.read('real'))).toBe('error:not-a-file')
          expect(await outcome(files.readSized('real'))).toBe('error:not-a-file')
          expect(await outcome(files.getDoc(''))).toBe('error:not-a-file')
          expect(await outcome(files.read(''))).toBe('error:not-a-file')
          expect(await outcome(files.open(''))).toBe('error:not-a-file')
          const opened = await files.open('real')
          expect(await outcome(opened.size())).toBe('error:not-a-file')
          await opened.close()
        })

        it('a file is not a directory', async () => {
          expect(await outcome(files.list('real/a.txt'))).toBe('error:not-a-directory')
          expect(await outcome(files.list('real/a.txt/below'))).toBe('error:not-a-directory')
          expect(await files.getDoc('real/a.txt/below')).toBeNull()
          expect(await files.stat('real/a.txt/below')).toBeNull()
        })

        it('a named pipe with no writer does not hang any read, and is not listed', async () => {
          execFileSync('mkfifo', [path.join(space.root, 'real', 'pipe')])
          const within = async <T>(call: Promise<T>): Promise<T | 'hung'> =>
            Promise.race([call, new Promise<'hung'>((resolve) => setTimeout(() => resolve('hung'), 2000))])
          expect(await within(outcome(files.getDoc('real/pipe')))).toBe('error:not-a-file')
          expect(await within(outcome(files.read('real/pipe')))).toBe('error:not-a-file')
          expect(await within(files.stat('real/pipe'))).toBeNull()
          expect(await within(files.resolve('real/pipe'))).toBe('real/pipe')
          expect((await files.list('real')).map((entry) => entry.name).sort()).toEqual(['a.txt', 'deep'])
        })

        it('nothing that is not a file is ever opened for its contents: a pipe, a socket', async () => {
          // What stands in here for a device node, which a test cannot make without being root: the agent's
          // container may be able to, and one can stand for a disk of this machine.
          execFileSync('mkfifo', [path.join(space.root, 'real', 'pipe')])
          const net = await import('net')
          const server = net.createServer().listen(path.join(space.root, 'real', 'sock'))
          await new Promise((resolve) => server.once('listening', resolve))
          try {
            for (const odd of ['real/pipe', 'real/sock']) {
              expect(await outcome(files.open(odd)), odd).toMatch(/^error:(not-a-file|not-accessible)$/)
              expect(await outcome(files.open(odd, { confined: true })), odd).toMatch(/^error:(not-a-file|not-accessible)$/)
              expect(await outcome(files.readSized(odd)), odd).toMatch(/^error:(not-a-file|not-accessible)$/)
              expect(await outcome(files.read(odd)), odd).toMatch(/^error:(not-a-file|not-accessible)$/)
              expect(await outcome(files.getDoc(odd)), odd).toMatch(/^error:(not-a-file|not-accessible)$/)
              expect(await files.stat(odd), odd).toBeNull()
            }
          } finally {
            await new Promise((resolve) => server.close(resolve))
          }
        })
      })

      describe('files this process may not read', () => {
        it.skipIf(process.getuid?.() === 0)('are still stat-ed and listed, and refused as not-accessible when read', async () => {
          fs.writeFileSync(path.join(space.root, 'real', 'locked.txt'), 'private', { mode: 0o000 })
          expect(await files.stat('real/locked.txt')).toMatchObject({ kind: 'file', size: 7, mode: 0 })
          expect((await files.list('real')).map((entry) => entry.name)).toContain('locked.txt')
          expect(await outcome(files.getDoc('real/locked.txt'))).toBe('error:not-accessible')
          expect(await outcome(files.read('real/locked.txt'))).toBe('error:not-accessible')
          expect(await files.resolve('real/locked.txt')).toBe('real/locked.txt')
        })

        it.skipIf(process.getuid?.() === 0)('a folder that cannot be entered hides what is below it, without an error that says more', async () => {
          fs.mkdirSync(path.join(space.root, 'closed'))
          fs.writeFileSync(path.join(space.root, 'closed', 'x.txt'), 'x')
          fs.chmodSync(path.join(space.root, 'closed'), 0o000)
          try {
            expect(await outcome(files.getDoc('closed/x.txt'))).toBe('error:not-accessible')
            expect(await outcome(files.stat('closed/x.txt'))).toBe('error:not-accessible')
            expect(await outcome(files.list('closed'))).toBe('error:not-accessible')
          } finally {
            fs.chmodSync(path.join(space.root, 'closed'), 0o755)
          }
        })
      })

      describe('an open file', () => {
        it('reads at offsets, past the end, and in the sizes asked for', async () => {
          const bytes = Buffer.from(Array.from({ length: 300_000 }, (_, i) => i % 251))
          fs.writeFileSync(path.join(space.root, 'real', 'big.bin'), bytes)
          const opened = await files.open('real/big.bin')
          try {
            expect(await opened.size()).toBe(300_000)
            expect(Buffer.from(await opened.readAt(0, 10)).equals(bytes.subarray(0, 10))).toBe(true)
            expect(Buffer.from(await opened.readAt(123_456, 70_000)).equals(bytes.subarray(123_456, 193_456))).toBe(true)
            expect((await opened.readAt(299_990, 100)).length).toBe(10)
            expect((await opened.readAt(300_000, 100)).length).toBe(0)
            expect((await opened.readAt(400_000, 100)).length).toBe(0)
          } finally {
            await opened.close()
          }
        })

        it('stops reading when its caller gives up', async () => {
          fs.writeFileSync(path.join(space.root, 'real', 'big.bin'), Buffer.alloc(100_000))
          const opened = await files.open('real/big.bin')
          try {
            const controller = new AbortController()
            controller.abort()
            await expect(opened.readAt(0, 1000, controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
          } finally {
            await opened.close()
          }
        })

        it('streams a range in the chunk size asked for', async () => {
          const bytes = Buffer.from(Array.from({ length: 10_000 }, (_, i) => i % 251))
          fs.writeFileSync(path.join(space.root, 'real', 'ranged.bin'), bytes)
          const opened = await files.open('real/ranged.bin')
          const chunks: number[] = []
          const collected: Buffer[] = []
          const reader = opened.stream({ start: 1000, end: 4999 }, { chunkBytes: 1024 }).getReader()
          for (;;) {
            const { done, value } = await reader.read()
            if (done) break
            chunks.push(value.length)
            collected.push(Buffer.from(value))
          }
          expect(chunks).toEqual([1024, 1024, 1024, 928])
          expect(Buffer.concat(collected).equals(bytes.subarray(1000, 5000))).toBe(true)
          await opened.close()
        })

        it('keeps reading the file it opened after its name is swapped for a link out', async () => {
          const opened = await files.open('real/a.txt')
          try {
            fs.rmSync(path.join(space.root, 'real', 'a.txt'))
            fs.symlinkSync('../../outside/secret.txt', path.join(space.root, 'real', 'a.txt'))
            expect(Buffer.from(await opened.readAt(0, 100)).toString()).toBe('inside')
          } finally {
            await opened.close()
          }
        })

        it('read and readSized check a byte range against the file they opened', async () => {
          expect(await outcome(files.read('real/a.txt', { start: 0, end: 6 }))).toBe('error:invalid-path')
          expect(await outcome(files.read('real/a.txt', { start: 3, end: 2 }))).toBe('error:invalid-path')
          expect(Buffer.from(await readAllBytes(await files.read('real/a.txt', { start: 2, end: 4 }))).toString()).toBe('sid')
          const sized = await files.readSized('real/a.txt', { range: { start: 1, end: 100 } })
          expect(sized.size).toBe(6)
          expect(Buffer.from(await readAllBytes(sized.stream)).toString()).toBe('nside')
        })
      })

      describe('a workspace changed while it is read', () => {
        it('lists the folder it opened, not the one its name was swapped to', async () => {
          // Swapped before the read on the kernel tier, between two steps of the walk on the other.
          const swap = (): void => {
            fs.renameSync(path.join(space.root, 'real'), path.join(space.root, 'moved'))
            fs.symlinkSync('../outside', path.join(space.root, 'real'))
          }
          let swapped = false
          if (tier === 'walk') {
            setWalkStepHookForTests(() => {
              if (!swapped) swap()
              swapped = true
            })
          } else {
            swap()
          }
          const listed = await outcome(files.list('real/deep'))
          if (typeof listed === 'string') expect(listed).toBe('error:not-found')
          else expect(listed.map((entry) => entry.name)).toEqual(['b.txt'])
          const names = await outcome(files.list('real'))
          if (typeof names !== 'string') expect(names.map((entry) => entry.name)).not.toContain('secret.txt')
        })

        it('never reads the secret while a folder is swapped back and forth with a link out', async () => {
          // Reads run on worker threads; this thread swaps `real` between the folder and a link out under them.
          fs.writeFileSync(path.join(space.outside, 'a.txt'), SECRET)
          const real = path.join(space.root, 'real')
          const parked = path.join(space.root, 'parked')
          const seen = new Set<string>()
          const deadline = Date.now() + 500
          let isLink = false
          while (Date.now() < deadline) {
            const reads = Array.from({ length: 32 }, (_, i) =>
              (i % 4 === 0
                ? files.getDoc('real/a.txt').then(decode)
                : i % 4 === 1
                  ? readText(files, 'real/a.txt')
                  : i % 4 === 2
                    ? files.stat('real/a.txt').then((stat) => (stat ? `size:${stat.size}` : null))
                    : files.list('real').then((entries) => entries.map((entry) => entry.name).join(','))
              ).catch((error: unknown) => (error instanceof WorkspaceFileError ? `error:${error.code}` : Promise.reject(error))),
            )
            let done = false
            const all = Promise.all(reads).finally(() => {
              done = true
            })
            for (let swaps = 0; !done && swaps < 200; swaps++) {
              if (isLink) {
                fs.rmSync(real)
                fs.renameSync(parked, real)
              } else {
                fs.renameSync(real, parked)
                fs.symlinkSync('../outside', real)
              }
              isLink = !isLink
              if (swaps % 4 === 3) await new Promise((resolve) => setImmediate(resolve))
            }
            for (const result of await all) seen.add(String(result))
          }
          expect([...seen].filter((result) => result.includes(SECRET))).toEqual([])
          // The secret is 18 bytes and sits beside a folder: neither its size nor its neighbours are ever reported.
          expect(seen).not.toContain(`size:${SECRET.length}`)
          expect([...seen].filter((result) => result.includes('secret.txt') || result.includes('folder'))).toEqual([])
          for (const result of seen) {
            expect(['inside', 'size:6', 'a.txt,deep', 'deep,a.txt', 'null', 'error:not-found', 'error:outside-workspace', 'error:not-a-directory']).toContain(result)
          }
        })

        it('picks up a workspace that was deleted and made again', async () => {
          expect(decode(await files.getDoc('real/a.txt'))).toBe('inside')
          fs.rmSync(space.root, { recursive: true })
          expect(await files.getDoc('real/a.txt')).toBeNull()
          expect(await files.list('')).toEqual([])
          fs.mkdirSync(path.join(space.root, 'real'), { recursive: true })
          fs.writeFileSync(path.join(space.root, 'real', 'a.txt'), 'made again')
          expect(decode(await files.getDoc('real/a.txt'))).toBe('made again')
          expect(await files.stat('real/a.txt')).toMatchObject({ size: 10 })
        })
      })

      describe('storage that fails', () => {
        // A read that cannot be made is not a file that is not there. A caller told "absent" for a document it
        // cannot reach would write a fresh one over it (an agent's secrets, its session index).
        const failing = async (code: string): Promise<() => void> => {
          const { calls } = await workspaceConfinement()
          const error = (): Promise<never> => Promise.reject(new NativeCallError('openat', code, 5))
          const spies = [vi.spyOn(calls!, 'openBeneathKernel').mockImplementation(error), vi.spyOn(calls!, 'openAt').mockImplementation(error)]
          // Present on macOS only, so typed as optional: spied on through a type that says it is there.
          if (calls!.statAt) spies.push(vi.spyOn(calls as unknown as { statAt: () => Promise<never> }, 'statAt').mockImplementation(error))
          return () => spies.forEach((spy) => spy.mockRestore())
        }

        it.each(['EIO', 'ESTALE', 'EMFILE', 'ENOMEM'])('%s is thrown by every read, never answered as "nothing there"', async (code) => {
          // The root is held before the storage starts failing, as it is in a running app.
          await files.getDoc('real/a.txt')
          const restore = await failing(code)
          try {
            await expect(files.getDoc('real/a.txt')).rejects.toMatchObject({ code })
            await expect(files.stat('real/a.txt')).rejects.toMatchObject({ code })
            await expect(files.list('real')).rejects.toMatchObject({ code })
            await expect(files.read('real/a.txt')).rejects.toMatchObject({ code })
            await expect(files.open('real/a.txt')).rejects.toMatchObject({ code })
            await expect(files.resolve('real/a.txt')).rejects.toMatchObject({ code })
            // Not even the root, which is otherwise "empty until the first write".
            await expect(files.list('')).rejects.toMatchObject({ code })
          } finally {
            restore()
          }
          expect(decode(await files.getDoc('real/a.txt'))).toBe('inside')
        })

        it('a stale handle on network storage is looked up once more, and the read answers', async () => {
          // What Node gives for ESTALE: it has no name for the errno, so only the number says what it is.
          const errno = -os.constants.errno.ESTALE
          const stale = Object.assign(new Error(`Unknown system error ${errno}, fstat`), { code: `Unknown system error ${errno}`, errno })
          await files.getDoc('real/a.txt')
          const { calls } = await workspaceConfinement()
          // Only the first open fails, whichever call the tier uses for it, as when the VM has just replaced the file.
          const staleOnce = (): (() => void) => {
            let failed = false
            type Open = NonNullable<typeof calls>['openAt']
            const failFirst = (real: Open): Open => (...args) => {
              if (failed) return real(...args)
              failed = true
              return Promise.reject(stale)
            }
            // Taken before spying: read after, they would be the spies themselves.
            const kernelOpen = failFirst(calls!.openBeneathKernel.bind(calls))
            const plainOpen = failFirst(calls!.openAt.bind(calls))
            const spies = [
              vi.spyOn(calls!, 'openBeneathKernel').mockImplementation(kernelOpen),
              vi.spyOn(calls!, 'openAt').mockImplementation(plainOpen),
            ]
            return () => spies.forEach((spy) => spy.mockRestore())
          }
          const reads: Array<[() => Promise<unknown>, unknown]> = [
            [async () => decode(await files.getDoc('real/a.txt')), 'inside'],
            [async () => (await files.stat('real/a.txt'))?.size, 6],
          ]
          for (const [read, expected] of reads) {
            const restore = staleOnce()
            try {
              expect(await read()).toBe(expected)
            } finally {
              restore()
            }
          }
        })

        describe('a file replaced on network storage (ESTALE)', () => {
          // The agent's machine replaces a file this one read a moment ago. This machine still knows the name
          // as the old file, and the storage answers ESTALE for it once: the next look finds the new file.
          // A `stat` of a path is asked again by the kernel itself; a look through a held folder is not.
          const staleOnce = async (): Promise<() => void> => {
            const { calls } = await workspaceConfinement()
            const error = (): Promise<never> => Promise.reject(new NativeCallError('openat', 'ESTALE', os.constants.errno.ESTALE))
            // One stale answer in all, from whichever call looks first. Only a name already known can be
            // stale: making a new file (a write's staged one) is left alone.
            let answeredStale = false
            const staleFirst = <Args extends unknown[], Result>(real: (...args: Args) => Promise<Result>, spared: (...args: Args) => boolean = () => false) =>
              (...args: Args): Promise<Result> => {
                if (answeredStale || spared(...args)) return real(...args)
                answeredStale = true
                return error()
              }
            // Taken before spying: read after, they would be the spies themselves.
            const kernelOpen = staleFirst(calls!.openBeneathKernel.bind(calls))
            const plainOpen = staleFirst(calls!.openAt.bind(calls), (_dirFd, _name, flags) => (flags & fs.constants.O_CREAT) !== 0)
            const spies: { mockRestore: () => void }[] = [
              vi.spyOn(calls!, 'openBeneathKernel').mockImplementation(kernelOpen),
              vi.spyOn(calls!, 'openAt').mockImplementation(plainOpen),
            ]
            if (calls!.statAt) {
              const statAt = staleFirst(calls!.statAt.bind(calls))
              spies.push(vi.spyOn(calls as unknown as { statAt: typeof statAt }, 'statAt').mockImplementation(statAt))
            }
            return () => spies.forEach((spy) => spy.mockRestore())
          }

          it.each<[string, (files: LocalFileOps) => Promise<unknown>, unknown]>([
            ['stat', (files) => files.stat('real/a.txt'), expect.objectContaining({ kind: 'file', size: 6 })],
            ['getDoc', (files) => files.getDoc('real/a.txt').then(decode), 'inside'],
            ['read', (files) => readText(files, 'real/a.txt'), 'inside'],
            ['resolve', (files) => files.resolve('real/a.txt'), 'real/a.txt'],
            ['list', (files) => files.list('real').then((entries) => entries.map((entry) => entry.name).sort()), ['a.txt', 'deep']],
          ])('%s asks once more and answers', async (_name, read, expected) => {
            await files.getDoc('real/a.txt')
            const restore = await staleOnce()
            try {
              expect(await read(files)).toEqual(expected)
            } finally {
              restore()
            }
          })

          it('the look at a file just opened is asked again too, in the shape Node reports it', async () => {
            await files.getDoc('real/a.txt')
            // Node has no name for ESTALE: its own calls fail with the number alone.
            const errno = -os.constants.errno.ESTALE
            const stale = Object.assign(new Error(`Unknown system error ${errno}: Unknown system error ${errno}, fstat`), {
              errno,
              code: `Unknown system error ${errno}`,
              syscall: 'fstat',
            })
            const fstat = vi.spyOn(fs, 'fstat').mockImplementationOnce(((_fd: number, done: (error: Error) => void) => done(stale)) as typeof fs.fstat)
            // The code under test reaches `fs` by its named exports, which follow the spy only once told to.
            syncBuiltinESMExports()
            const before = openFdCount()
            try {
              expect(await readText(files, 'real/a.txt')).toBe('inside')
              expect(fstat.mock.calls.length).toBeGreaterThan(1)
            } finally {
              fstat.mockRestore()
              syncBuiltinESMExports()
            }
            // The file opened on the try that failed was closed.
            await settle()
            expect(openFdCount()).toBe(before)
          })

          it('a write over a file that was just replaced is made', async () => {
            await files.getDoc('real/a.txt')
            const restore = await staleOnce()
            try {
              await files.putDoc('real/deep/b.txt', 'written')
            } finally {
              restore()
            }
            expect(decode(await files.getDoc('real/deep/b.txt'))).toBe('written')
          })

          it('a delete of a file that was just replaced is made', async () => {
            await files.getDoc('real/a.txt')
            const restore = await staleOnce()
            try {
              await files.delete('real/deep/b.txt')
            } finally {
              restore()
            }
            expect(await files.stat('real/deep/b.txt')).toBeNull()
          })
        })

        it('permission denied is not-accessible, and a name too long is invalid-path', async () => {
          await files.getDoc('real/a.txt')
          const restore = await failing('EACCES')
          try {
            expect(await outcome(files.getDoc('real/a.txt'))).toBe('error:not-accessible')
            expect(await outcome(files.stat('real/a.txt'))).toBe('error:not-accessible')
            expect(await outcome(files.list('real'))).toBe('error:not-accessible')
            expect(await outcome(files.read('real/a.txt'))).toBe('error:not-accessible')
          } finally {
            restore()
          }
          const long = `${'n'.repeat(300)}.txt`
          expect(await outcome(files.getDoc(`real/${long}`))).toBe('error:invalid-path')
          expect(await outcome(files.stat(`real/${long}`))).toBe('error:invalid-path')
          expect(await outcome(files.read(`real/${long}`))).toBe('error:invalid-path')
        })
      })

      describe('a workspace with no folder yet', () => {
        it('is an empty root, and nothing in it', async () => {
          const fresh = new LocalFileOps(() => path.join(space.base, 'not-made-yet'))
          expect(await fresh.list('')).toEqual([])
          expect(await fresh.stat('')).toEqual({ kind: 'directory', size: 0, mtimeMs: 0 })
          expect(await fresh.stat('anything')).toBeNull()
          expect(await fresh.getDoc('anything')).toBeNull()
          expect(await fresh.resolve('')).toBeNull()
          expect(await fresh.resolve('anything')).toBeNull()
          expect(await outcome(fresh.read('anything'))).toBe('error:not-found')
          expect(await outcome(fresh.list('anything'))).toBe('error:not-found')
        })
      })

      describe('load and leaks', () => {
        it('answers a thousand reads at once, each with its own file', async () => {
          fs.mkdirSync(path.join(space.root, 'many'))
          for (let i = 0; i < 250; i++) fs.writeFileSync(path.join(space.root, 'many', `f${i}.txt`), `content ${i}`)
          const results = await Promise.all(
            Array.from({ length: 1000 }, (_, i) =>
              i % 4 === 3 ? files.getDoc('file-link-out') : files.getDoc(`many/f${i % 250}.txt`).then((bytes) => [i % 250, decode(bytes)] as const),
            ),
          )
          for (const result of results) {
            if (result === null) continue
            const [index, text] = result as readonly [number, string | null]
            expect(text).toBe(`content ${index}`)
          }
          expect(results.filter((result) => result === null)).toHaveLength(250)
        })

        it('leaves no file open after reads that succeed, fail, are refused, or are abandoned', async () => {
          // One read first, so the workspace root is already held and counted.
          await files.getDoc('real/a.txt')
          await settle()
          const before = openFdCount()
          for (let round = 0; round < 20; round++) {
            await files.getDoc('real/a.txt')
            await files.getDoc('file-link-out')
            await files.getDoc('missing')
            await outcome(files.getDoc('real'))
            await files.stat('real/a.txt')
            await files.stat('folder-link-out/secret.txt')
            await files.list('real')
            await outcome(files.list('folder-link-out'))
            await outcome(files.list('real/a.txt'))
            await files.resolve('folder-link-inside/a.txt')
            await outcome(files.resolve('file-link-out'))
            await readText(files, 'real/a.txt')
            await outcome(files.read('file-link-out'))
            await outcome(files.read('real'))
            await outcome(files.read('real/a.txt', { start: 0, end: 99 }))
            const opened = await files.open('real/a.txt')
            await opened.readAt(0, 3)
            await opened.close()
            await opened.close()
            // A stream nobody finishes reading: cancelling it gives the file back.
            const abandoned = await files.read('real/deep/b.txt')
            await abandoned.cancel()
            const sized = await files.readSized('real/a.txt')
            await sized.stream.cancel()
            const empty = await files.readSized('real/a.txt', { range: { start: 50, end: 60 } })
            await readAllBytes(empty.stream)
          }
          await settle()
          expect(openFdCount()).toBe(before)
        })
      })

      describe('names', () => {
        it('lists and reads names with spaces, accents, emoji and the longest length allowed', async () => {
          const names = ['with space.txt', 'déjà vu.md', '日本語.txt', '🙂.txt', `${'n'.repeat(251)}.txt`, '.hidden']
          fs.mkdirSync(path.join(space.root, 'names'))
          for (const name of names) fs.writeFileSync(path.join(space.root, 'names', name), name)
          const listed = await files.list('names')
          expect(listed.map((entry) => entry.name.normalize('NFC')).sort()).toEqual(names.map((name) => name.normalize('NFC')).sort())
          for (const entry of listed) {
            expect(decode(await files.getDoc(entry.path))?.normalize('NFC')).toBe(entry.name.normalize('NFC'))
            expect(await files.stat(entry.path)).toMatchObject({ kind: 'file' })
          }
        })

        it('lists a folder of 3,000 entries, each once, with its kind', async () => {
          fs.mkdirSync(path.join(space.root, 'large'))
          for (let i = 0; i < 3000; i++) {
            if (i % 10 === 0) fs.mkdirSync(path.join(space.root, 'large', `d${i}`))
            else fs.writeFileSync(path.join(space.root, 'large', `f${i}`), '')
          }
          const listed = await files.list('large')
          expect(listed).toHaveLength(3000)
          expect(new Set(listed.map((entry) => entry.name)).size).toBe(3000)
          expect(listed.filter((entry) => entry.kind === 'directory')).toHaveLength(300)
          expect(listed.every((entry) => entry.path === `large/${entry.name}`)).toBe(true)
        })

        it('looks at entries the storage left unsaid several at a time, and settles each one', async () => {
          fs.mkdirSync(path.join(space.root, 'unsaid'))
          for (let i = 0; i < 200; i++) {
            if (i % 10 === 0) fs.mkdirSync(path.join(space.root, 'unsaid', `d${i}`))
            else fs.writeFileSync(path.join(space.root, 'unsaid', `f${i}`), '')
          }
          fs.symlinkSync('f1', path.join(space.root, 'unsaid', 'link'))
          const { calls } = await workspaceConfinement()
          // Taken before spying: read after, they would be the spies themselves.
          const listFolder = calls!.listFolder.bind(calls)
          const openAt = calls!.openAt.bind(calls)
          const statAt = calls!.statAt?.bind(calls)
          // The folder is held before the looks are counted: opening it is not a look at an entry.
          await files.list('unsaid')
          let inFlight = 0
          let most = 0
          const counted = async <Result>(look: () => Promise<Result>): Promise<Result> => {
            most = Math.max(most, ++inFlight)
            try {
              await settle()
              return await look()
            } finally {
              inFlight--
            }
          }
          const spies: { mockRestore: () => void }[] = [
            vi.spyOn(calls!, 'listFolder').mockImplementation(async (fd) => (await listFolder(fd)).map((entry) => ({ ...entry, kind: 'unknown' as const }))),
            vi.spyOn(calls!, 'openAt').mockImplementation((...args) => counted(() => openAt(...args))),
          ]
          // Present on macOS only, so typed as optional: spied on through a type that says it is there.
          if (statAt) spies.push(vi.spyOn(calls as unknown as { statAt: typeof statAt }, 'statAt').mockImplementation((...args) => counted(() => statAt(...args))))
          try {
            const listed = await files.list('unsaid')
            expect(listed).toHaveLength(200)
            expect(listed.filter((entry) => entry.kind === 'directory')).toHaveLength(20)
            expect(listed.some((entry) => entry.name === 'link')).toBe(false)
            expect(most).toBeGreaterThan(1)
            expect(most).toBeLessThanOrEqual(32)
          } finally {
            for (const spy of spies) spy.mockRestore()
          }
        })

        describe('the names that may be files', () => {
          beforeEach(() => {
            fs.mkdirSync(path.join(space.root, 'mixed', 'folder'), { recursive: true })
            fs.writeFileSync(path.join(space.root, 'mixed', 'a.jsonl'), '')
            fs.symlinkSync('a.jsonl', path.join(space.root, 'mixed', 'link.jsonl'))
          })

          it('are the regular files alone on storage that says what each entry is', async () => {
            expect(await files.listPossibleFileNames('mixed')).toEqual(['a.jsonl'])
          })

          it('include every entry the storage left unsaid, and none of them is looked at', async () => {
            const { calls } = await workspaceConfinement()
            const listFolder = calls!.listFolder.bind(calls)
            const unsaid = vi.spyOn(calls!, 'listFolder').mockImplementation(async (fd) => (await listFolder(fd)).map((entry) => ({ ...entry, kind: 'unknown' as const })))
            // The folder is held before the looks are watched for: opening it is not a look at an entry.
            await files.list('mixed')
            const looks: { mock: { calls: unknown[][] }; mockRestore: () => void }[] = [vi.spyOn(calls!, 'openAt'), vi.spyOn(calls!, 'openBeneathKernel')]
            // Present on macOS only, so typed as optional: spied on through a type that says it is there.
            if (calls!.statAt) looks.push(vi.spyOn(calls as unknown as { statAt: (...args: unknown[]) => Promise<unknown> }, 'statAt'))
            try {
              expect((await files.listPossibleFileNames('mixed')).sort()).toEqual(['a.jsonl', 'folder', 'link.jsonl'])
              const lookedAt = looks.flatMap((look) => look.mock.calls.map((call) => call[1]))
              expect(lookedAt.filter((name) => ['a.jsonl', 'folder', 'link.jsonl'].includes(String(name)))).toEqual([])
              // A full listing still settles each one: the link is left out, the folder is a folder.
              expect((await files.list('mixed')).map((entry) => `${entry.name}:${entry.kind}`).sort()).toEqual(['a.jsonl:file', 'folder:directory'])
            } finally {
              for (const spy of [unsaid, ...looks]) spy.mockRestore()
            }
          })

          it('answer as a listing does for a folder that is not there', async () => {
            expect(await outcome(files.listPossibleFileNames('nowhere'))).toBe('error:not-found')
          })
        })
      })
    })
  }

  describe('a root that opts out of confinement', () => {
    let space: Planted

    beforeEach(() => {
      forceWorkspaceConfinementTierForTests(null)
      space = plant()
    })
    afterEach(() => {
      releaseAllHeldRootsForTests()
      fs.rmSync(space.base, { recursive: true, force: true })
    })

    it('goes by path as before: this is for a folder a person picked, which has its own link rules', async () => {
      const byPath = new LocalFileOps(() => space.root, { confinement: 'path' })
      expect(decode(await byPath.getDoc('file-link-out'))).toBe(SECRET)
      // The same root without the option is confined.
      expect(await new LocalFileOps(() => space.root).getDoc('file-link-out')).toBeNull()
    })
  })
})

// The whole contract, on each tier: reads are confined, writes are not yet, and the two must agree on every case.
for (const tier of ['kernel', 'walk', 'path'] as const) {
  describe.skipIf(!supported)(`on the ${tier} tier`, () => {
    describeFileOpsContract(`LocalFileOps (${tier})`, async () => {
      forceWorkspaceConfinementTierForTests(null)
      const machineTier = (await workspaceConfinement()).tier
      // A machine without the kernel call runs this block on its best tier instead: still the contract, once more.
      forceWorkspaceConfinementTierForTests(tier === 'kernel' && machineTier !== 'kernel' ? null : tier)
      const parent = await fs.promises.mkdtemp(path.join(os.tmpdir(), `local-file-ops-${tier}-`))
      const root = path.join(parent, 'workspace')
      return {
        files: new LocalFileOps(() => root),
        dispose: async () => {
          forceWorkspaceConfinementTierForTests(null)
          releaseAllHeldRootsForTests()
          await fs.promises.rm(parent, { recursive: true, force: true })
        },
      }
    })
  })
}
