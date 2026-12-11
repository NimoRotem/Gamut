/**
 * A workspace with Windows links in it. Windows has three kinds a host call
 * follows without being asked: a junction (any user can make one), a folder
 * symbolic link and a file symbolic link (both need Developer Mode or an
 * administrator). Each is planted here pointing out of the workspace, and
 * every `LocalFileOps` call is made through it.
 *
 * Two rules, the ones `docs/workspace-confinement.md` states for every
 * platform: nothing outside the workspace is returned, and the folder outside
 * is byte for byte what it was after every test.
 *
 * Windows only: the other platforms have their own suites
 * (`local-file-ops.confined-reads.test.ts`, `...confined-writes.test.ts`).
 */
import fs from 'fs'
import os from 'os'
import path from 'path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { LocalFileOps } from './local-file-ops'
import { WorkspaceFileError } from './workspace-path'

const onWindows = process.platform === 'win32'
const SECRET = 'TOP-SECRET-OUTSIDE'

/** Whether this process may create symbolic links: Developer Mode, or an administrator. A junction needs neither. */
function mayCreateSymbolicLinks(): boolean {
  if (!onWindows) return false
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

describe.skipIf(!onWindows)('LocalFileOps on Windows, with links planted in the workspace', () => {
  let base: string
  let root: string
  let outside: string
  let files: LocalFileOps
  let before: string

  beforeEach(() => {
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
    const after = snapshot(outside)
    fs.rmSync(base, { recursive: true, force: true })
    expect(after, 'the folder outside the workspace was changed').toBe(before)
  })

  it('still follows a junction that stays inside the workspace', async () => {
    expect(new TextDecoder().decode((await files.getDoc('junction-inside/a.txt'))!)).toBe('inside')
    await files.write('junction-inside/new.txt', bytes('written'))
    expect(fs.readFileSync(path.join(root, 'real', 'new.txt'), 'utf-8')).toBe('written')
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

    it('a write replaces the link with a file inside the workspace', async () => {
      await files.write('file-symlink-out', bytes('mine now'))
      expect(fs.lstatSync(path.join(root, 'file-symlink-out')).isSymbolicLink()).toBe(false)
      expect(fs.readFileSync(path.join(root, 'file-symlink-out'), 'utf-8')).toBe('mine now')
    })
  })
})
