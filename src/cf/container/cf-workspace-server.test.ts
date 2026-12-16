import { afterEach, describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { appendFileSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { chmod, lstat, mkdir, mkdtemp, readFile, readlink, rename, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createWorkspaceService } from './cf-workspace-service.mjs'
import { SavedWorkspace } from '../lib/saved-workspace'
import { memoryR2Bucket } from '../testing/memory-r2-bucket'

type Stored = { text: string; mode?: string; mtime?: string; link?: string; removed?: boolean; version?: string }

/**
 * The store as the Worker and R2 answer it: one object per file at its path, each upload with a
 * version of its own, what is held until the container has exited, and the removals asked of it.
 */
function fakeStore() {
  const files = new Map<string, Stored>()
  const held = new Map<string, Stored>()
  const removals: Array<{ key: string; version?: string }> = []
  const deferred: Array<Array<{ key: string; version?: string }>> = []
  const moves: Array<{ from: string; fromVersion: string; to: string; toVersion: string | null; keepSource: boolean }> = []
  // tooLong: keys the store cannot hold. unmoved: new paths it does not move to, as if the source were gone.
  // planCold: files the agent's object leaves out of a pack (coldFiles).
  const state = { failSaves: 0, uploads: 0, tooLong: new Set<string>(), unmoved: new Set<string>(), planCold: new Set<string>() }
  // The packs and their manifests by name, and the seals of the containers that stored them.
  const packs = new Map<string, Uint8Array<ArrayBuffer>>()
  const seals: Array<{ generation: string; stale: string[] }> = []
  // The version each save said it expected at its path (x-expected-version), and what the store held there.
  const expected: Array<{ key: string; expected: string; found: string | null }> = []
  const fetch = async (input: string, init: { method?: string; body?: unknown; headers?: Record<string, string> } = {}): Promise<Response> => {
    const { pathname } = new URL(input)
    if (pathname === '/pack/plan') {
      const { files: planned } = JSON.parse(String(init.body)) as { files: Array<{ path: string }> }
      return Response.json({ cold: planned.map((file) => file.path).filter((path) => state.planCold.has(path)) })
    }
    if (pathname === '/pack/seal') {
      seals.push(JSON.parse(String(init.body)))
      return new Response(null, { status: 204 })
    }
    if (pathname.startsWith('/pack/')) {
      const name = pathname.slice('/pack/'.length)
      if (init.method !== 'PUT') {
        const bytes = packs.get(name)
        if (!bytes) return new Response(null, { status: 404 })
        const range = /^bytes=(\d+)-(\d+)$/.exec(init.headers?.range ?? '')
        if (!range) return new Response(bytes)
        const end = Math.min(Number(range[2]), bytes.length - 1)
        return new Response(bytes.slice(Number(range[1]), end + 1), { status: 206, headers: { 'content-range': `bytes ${range[1]}-${end}/${bytes.length}` } })
      }
      packs.set(name, new Uint8Array(await new Response(init.body as BodyInit).arrayBuffer()))
      return new Response(null, { status: 204 })
    }
    if (pathname === '/list') {
      const objects = [...files].map(([key, stored]) => ({ key, size: stored.text.length, version: stored.version, customMetadata: {} }))
      return Response.json({ objects, folders: [] })
    }
    const saved = /^\/(files|held)\/(.+)$/.exec(pathname)
    if (saved && init.method !== 'PUT') {
      const stored = files.get(decodeURIComponent(saved[2]))
      return stored ? new Response(stored.text) : new Response(null, { status: 404 })
    }
    if (!saved && pathname !== '/remove' && pathname !== '/move') return new Response(null, { status: 404 })
    if (state.failSaves > 0) {
      state.failSaves--
      return new Response('the store is away', { status: 503 })
    }
    if (pathname === '/move') {
      const moved = (JSON.parse(String(init.body)) as { moves: typeof moves }).moves.map((move) => {
        moves.push(move)
        if (state.tooLong.has(move.to)) return { refused: true }
        const source = files.get(move.from)
        if (!state.unmoved.has(move.to) && source?.version === move.fromVersion && (files.get(move.to)?.version ?? null) === move.toVersion) {
          files.set(move.to, { ...source, version: `v${++state.uploads}` })
          if (!move.keepSource) files.delete(move.from)
          return { version: files.get(move.to)!.version }
        }
        return { version: null }
      })
      return Response.json({ moved })
    }
    if (!saved) {
      const request = JSON.parse(String(init.body)) as { entries: typeof removals; afterExit?: boolean }
      if (request.afterExit) {
        deferred.push(request.entries)
        return new Response(null, { status: 204 })
      }
      for (const entry of request.entries) {
        removals.push(entry)
        files.delete(entry.key)
      }
      return new Response(null, { status: 204 })
    }
    const headers = init.headers ?? {}
    const text = init.body ? await new Response(init.body as ReadableStream).text() : ''
    if (headers['x-content-length'] !== undefined && text.length !== Number(headers['x-content-length'])) return new Response('the file changed since it was looked at', { status: 409 })
    if (state.tooLong.has(decodeURIComponent(saved[2]))) return new Response('the path is too long to save', { status: 400 })
    const link = headers['x-link'] === undefined ? undefined : decodeURIComponent(headers['x-link'])
    if (saved[1] === 'held') {
      held.set(decodeURIComponent(saved[2]), { text, mode: headers['x-mode'], mtime: headers['x-mtime'], link, removed: headers['x-removed'] === '1' })
      return new Response(null, { status: 204 })
    }
    if (headers['x-expected-version']) expected.push({ key: decodeURIComponent(saved[2]), expected: headers['x-expected-version'], found: files.get(decodeURIComponent(saved[2]))?.version ?? null })
    const version = `v${++state.uploads}`
    files.set(decodeURIComponent(saved[2]), { text, mode: headers['x-mode'], mtime: headers['x-mtime'], link, version })
    return new Response(null, { status: 204, headers: { 'x-version': version } })
  }
  return { fetch, files, held, removals, deferred, moves, state, packs, seals, expected }
}

/** The store with some requests answered by `answer`; the store answers a request it returns nothing for. */
function storeWith(answer: (input: string, init: { method?: string }) => Response | undefined | Promise<Response | undefined>) {
  const store = fakeStore()
  const fetch = async (input: string, init: Parameters<typeof store.fetch>[1] = {}): Promise<Response> => {
    const own = await answer(input, init)
    if (!own) return store.fetch(input, init)
    if (init.body && typeof init.body !== 'string') await new Response(init.body as ReadableStream).text()
    return own
  }
  return { ...store, fetch }
}

/** The agent's process, as far as the cf-workspace-server uses it. */
class FakeAgent extends EventEmitter {
  exitCode: number | null = null
  signalCode: string | null = null
  signals: string[] = []
  kill(signal: string): void {
    this.signals.push(signal)
    this.signalCode = signal
    queueMicrotask(() => this.emit('exit', null))
  }
}

let root = ''
let server: http.Server | undefined
let service: ReturnType<typeof createWorkspaceService> | undefined

afterEach(async () => {
  service?.close()
  await new Promise((resolve) => (server ? server.close(resolve) : resolve(undefined)))
  server = undefined
  await rm(root, { recursive: true, force: true })
  vi.restoreAllMocks()
})

async function running(store = fakeStore(), mountCold?: (files: Array<{ path: string }>) => Promise<void>, batchMs = 20, packStallMs?: number) {
  root = await mkdtemp(join(tmpdir(), 'cf-workspace-'))
  const agent = new FakeAgent()
  const exits: number[] = []
  service = createWorkspaceService({ workspace: root, store: 'http://workspace.internal', launch: () => agent, exit: (code: number) => void exits.push(code), mountCold, fetch: store.fetch as unknown as typeof fetch, batchMs, packStallMs })
  server = http.createServer(service.handle)
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const post = (path: string, body?: unknown) => fetch(`${origin}${path}`, { method: 'POST', body: body === undefined ? undefined : JSON.stringify(body) })
  return { store, agent, exits, origin, post }
}

describe('the cf-workspace-server', () => {
  it.each([
    { pageSize: 1000, folderRequests: 0 },
    { pageSize: 2, folderRequests: 6 },
  ])('lists every saved entry once, in one page as R2 answers it, or past one page folder by folder (%o)', async ({ pageSize, folderRequests }) => {
    const bucket = memoryR2Bucket(pageSize)
    const keys = ['AGENTS.md', 'notes/', 'notes/archive/2025.md', 'notes/mon.md', 'notes/tue.md', 'reports/q3.md']
    for (const key of keys) await bucket.put(`agents/test/files/${key}`, 'x', { customMetadata: { mode: '644' } })
    const workspace = new SavedWorkspace(bucket, 'test')
    const asked: string[] = []
    const store = storeWith(async (input) => {
      const url = new URL(input)
      if (url.pathname !== '/list') return undefined
      asked.push(url.search)
      return Response.json(await workspace.page(url.searchParams.get('folder'), url.searchParams.get('cursor') ?? undefined))
    })
    const { post } = await running(store)

    const listed = (await (await post('/list')).json()) as Array<{ key: string; customMetadata: Record<string, string> }>

    expect(listed.map((object) => object.key).sort()).toEqual(keys)
    expect(listed[0].customMetadata).toEqual({ mode: '644' })
    expect(asked[0]).toBe('')
    expect(asked.filter((query) => query.includes('folder='))).toHaveLength(folderRequests)
  })

  it('restores directly from the store and removes entries hidden by a file', async () => {
    const store = fakeStore()
    store.files.set('reports/q3.md', { text: 'Old report', version: 'old' })
    store.files.set('reports', { text: 'Current report', version: 'new' })
    const { origin } = await running(store)

    const response = await fetch(`${origin}/list`, { method: 'POST', headers: { 'x-restore-budget-ms': '2000' } })

    expect(response.status).toBe(204)
    expect(await readFile(join(root, 'reports'), 'utf8')).toBe('Current report')
    expect(store.removals).toEqual([{ key: 'reports/q3.md', version: 'old' }])
  })

  it('restores files, folders and links with their modes and times, and again after a restore that failed halfway', async () => {
    const store = fakeStore()
    store.files.set('reports/q3.md', { text: '# Q3 report' })
    const { post } = await running(store)
    const changedAt = Date.UTC(2026, 9, 22, 12)
    const files = [
      { path: 'reports/q3.md', size: 11, mode: 0o600, mtimeMs: changedAt, kind: 'file' },
      { path: 'latest.md', size: 0, mode: 0o777, kind: 'symlink', target: 'reports/q3.md' },
      { path: 'drafts', size: 0, mode: 0o755, kind: 'dir' },
    ]

    expect((await post('/restore', { files })).status).toBe(200)
    // The link is there already: the second restore replaces it.
    expect((await post('/restore', { files })).status).toBe(200)

    expect(await readFile(join(root, 'reports/q3.md'), 'utf8')).toBe('# Q3 report')
    const restored = await stat(join(root, 'reports/q3.md'))
    expect(restored.mode & 0o777).toBe(0o600)
    expect(restored.mtimeMs).toBe(changedAt)
    expect(await readlink(join(root, 'latest.md'))).toBe('reports/q3.md')
    expect((await lstat(join(root, 'drafts'))).isDirectory()).toBe(true)
  })

  it('leaves out a file whose bytes the store does not have, and restores the rest', async () => {
    const store = fakeStore()
    store.files.set('reports/q3.md', { text: '# Q3 report' })
    const { post } = await running(store)
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const response = await post('/restore', { files: [
      { path: 'notes.md', size: 1, mode: 0o644, kind: 'file' },
      { path: 'reports/q3.md', size: 11, mode: 0o644, kind: 'file' },
    ] })
    expect(response.status).toBe(200)
    expect(await response.text()).toBe('restored 1 files; left out 1 whose bytes are missing')
    expect(await readFile(join(root, 'reports/q3.md'), 'utf8')).toBe('# Q3 report')
    await expect(lstat(join(root, 'notes.md'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('leaves in the store the files the restore names as cold, and copies the others', async () => {
    const store = fakeStore()
    store.files.set('reports/q3.md', { text: '# Q3 report' })
    store.files.set('notes.md', { text: '# Notes' })
    const video = 'the bytes of a launch video'
    const changedAt = Date.UTC(2026, 9, 22, 12)
    // The mount, as far as the server sees it: the cold files are at their paths.
    const mounted: string[] = []
    const { post } = await running(store, async (files) => {
      for (const file of files) {
        mounted.push(file.path)
        await mkdir(dirname(join(root, file.path)), { recursive: true })
        await writeFile(join(root, file.path), video)
      }
    })

    const response = await post('/restore', { cold: ['media/launch.mp4'], files: [
      { path: 'media/launch.mp4', size: video.length, mode: 0o600, mtimeMs: changedAt, kind: 'file' },
      { path: 'reports/q3.md', size: 11, mode: 0o644, kind: 'file' },
      { path: 'notes.md', size: 7, mode: 0o644, kind: 'file' },
      { path: 'drafts', size: 0, mode: 0o755, kind: 'dir' },
    ] })

    expect(await response.text()).toBe('restored 3 files; kept 1 in the store')
    expect(mounted).toEqual(['media/launch.mp4'])
    expect(await readFile(join(root, 'reports/q3.md'), 'utf8')).toBe('# Q3 report')
    const cold = await stat(join(root, 'media/launch.mp4'))
    expect([cold.mode & 0o777, cold.mtimeMs]).toEqual([0o600, changedAt])
    // A save finds every restored file as it is saved: nothing is stored again, and the cold file is not read.
    await post('/launch')
    await post('/save')
    expect([...store.files.keys()].filter((key) => !key.endsWith('/'))).toEqual(['reports/q3.md', 'notes.md'])
    expect(store.files.get('notes.md')?.mode).toBeUndefined()
    expect(store.held.size).toBe(0)
  })

  it('leaves a cold file as the mount shows it when that is its saved mode, and its saved time to the second', async () => {
    const video = 'the bytes of a launch video'
    const shownAt = Date.UTC(2026, 9, 22, 12)
    const store = fakeStore()
    const { post } = await running(store, async (files) => {
      for (const file of files) {
        await mkdir(dirname(join(root, file.path)), { recursive: true })
        await writeFile(join(root, file.path), video, { mode: 0o644 })
        await utimes(join(root, file.path), new Date(), new Date(shownAt))
      }
    })

    await post('/restore', { cold: ['media/launch.mp4'], files: [{ path: 'media/launch.mp4', size: video.length, mode: 0o644, mtimeMs: shownAt + 123, kind: 'file' }] })

    // Not set: a time that was set would read back with its milliseconds.
    expect((await stat(join(root, 'media/launch.mp4'))).mtimeMs).toBe(shownAt)
    await post('/launch')
    await post('/save')
    expect(store.held.size).toBe(0)
  })

  it('saves only once the agent is launched, and launches it once', async () => {
    const { post, origin, store } = await running()
    expect((await post('/save')).status).toBe(409)
    expect(await (await fetch(`${origin}/state`)).json()).toEqual({ launched: false })

    await post('/launch')
    await post('/launch')
    expect(await (await fetch(`${origin}/state`)).json()).toEqual({ launched: true })

    await writeFile(join(root, 'notes.md'), 'call Dana')
    expect(await (await post('/save')).text()).toBe('1 stored, 0 removed')
    expect(store.files.get('notes.md')?.text).toBe('call Dana')
  })

  it('saves a change a moment after it happens, at its path with its mode and time, and removes what was removed', async () => {
    const { post, store } = await running()
    await post('/launch')

    await mkdir(join(root, 'reports'))
    await writeFile(join(root, 'reports/q3.md'), '# Q3 report')
    await chmod(join(root, 'reports/q3.md'), 0o600)

    await vi.waitFor(() => expect(store.files.get('reports/q3.md')).toMatchObject({ text: '# Q3 report', mode: '600' }), { timeout: 5_000 })
    expect(Number(store.files.get('reports/q3.md')?.mtime)).toBe(Math.round((await stat(join(root, 'reports/q3.md'))).mtimeMs))
    // The folder is an entry of its own, which keeps its mode.
    expect(store.files.get('reports/')?.mode).toBe(((await stat(join(root, 'reports'))).mode & 0o777).toString(8))

    await rm(join(root, 'reports'), { recursive: true })
    await vi.waitFor(() => expect(store.files.size).toBe(0), { timeout: 5_000 })
  })

  it('saves a link with its target', async () => {
    const { post, store } = await running()
    await post('/launch')
    await writeFile(join(root, 'q3.md'), '# Q3 report')
    const { symlink } = await import('node:fs/promises')
    await symlink('q3.md', join(root, 'latest.md'))

    await vi.waitFor(() => expect(store.files.get('latest.md')).toMatchObject({ text: '', link: 'q3.md' }), { timeout: 5_000 })
  })

  it('removes the file where a folder is now, and what was under a folder that is a file now', async () => {
    const { post, store } = await running()
    await post('/launch')
    await writeFile(join(root, 'plan'), 'one file')
    await mkdir(join(root, 'notes'))
    await writeFile(join(root, 'notes/monday.md'), 'call Dana')
    await post('/save')
    expect([...store.files.keys()].sort()).toEqual(['notes/', 'notes/monday.md', 'plan'])

    await rm(join(root, 'plan'))
    await mkdir(join(root, 'plan'))
    await writeFile(join(root, 'plan/week.md'), 'ship the report')
    await rm(join(root, 'notes'), { recursive: true })
    await writeFile(join(root, 'notes'), 'now a file')
    await post('/save')

    expect([...store.files.keys()].sort()).toEqual(['notes', 'plan/', 'plan/week.md'])
    expect(store.files.get('notes')?.text).toBe('now a file')
  })

  it('saves a folder that became a file a moment after it happens, when the events also name what was under it', async () => {
    const { post, store } = await running()
    await post('/launch')
    await mkdir(join(root, 'notes/2026'), { recursive: true })
    await writeFile(join(root, 'notes/2026/monday.md'), 'call Dana')
    await vi.waitFor(() => expect(store.files.has('notes/2026/monday.md')).toBe(true), { timeout: 5_000 })

    await rm(join(root, 'notes'), { recursive: true })
    await writeFile(join(root, 'notes'), 'now a file')

    await vi.waitFor(() => expect([...store.files.keys()]).toEqual(['notes']), { timeout: 5_000 })
    expect(store.files.get('notes')?.text).toBe('now a file')
  })

  it('stores a moved file at its new path before it removes the old one', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const { post, store } = await running()
    await post('/launch')
    await writeFile(join(root, 'draft.md'), '# Q3 report')
    await post('/save')

    // The store is away for the first request of the save: the new path is not stored, and the old one stays.
    store.state.failSaves = 1
    await rename(join(root, 'draft.md'), join(root, 'q3.md'))
    expect((await post('/save')).status).toBe(500)
    expect([...store.files.keys()]).toEqual(['draft.md'])

    await vi.waitFor(() => expect([...store.files.keys()]).toEqual(['q3.md']), { timeout: 5_000 })
  })

  it('holds a change at the path of a cold file beside it: the mount still reads the file there', async () => {
    const video = 'the bytes of a launch video'
    const store = fakeStore()
    store.files.set('media/launch.mp4', { text: video })
    const { post } = await running(store, async (files) => {
      for (const file of files) {
        await mkdir(dirname(join(root, file.path)), { recursive: true })
        await writeFile(join(root, file.path), video)
      }
    })
    await post('/restore', { cold: ['media/launch.mp4'], files: [{ path: 'media/launch.mp4', size: video.length, mode: 0o644, kind: 'file' }] })
    await post('/launch')

    // Moved: the bytes go to the new path, and the old path's removal waits.
    await rename(join(root, 'media/launch.mp4'), join(root, 'media/first-cut.mp4'))
    await post('/save')
    expect(store.files.get('media/first-cut.mp4')?.text).toBe(video)
    expect(store.files.get('media/launch.mp4')?.text).toBe(video)
    expect(store.held.get('media/launch.mp4')).toMatchObject({ removed: true })

    // A new file at the old path waits too.
    await writeFile(join(root, 'media/launch.mp4'), 'the final cut')
    await post('/save')
    expect(store.files.get('media/launch.mp4')?.text).toBe(video)
    expect(store.held.get('media/launch.mp4')).toMatchObject({ text: 'the final cut', removed: false })
  })

  it('moves a file in the store as one job, without uploading it again', async () => {
    const store = fakeStore()
    const { post } = await running(store)
    await post('/launch')
    await writeFile(join(root, 'draft.md'), '# Q3 report')
    await post('/save')
    const draft = store.files.get('draft.md')?.version
    const uploads = store.state.uploads

    await rename(join(root, 'draft.md'), join(root, 'q3.md'))
    expect((await post('/save')).status).toBe(200)

    expect(store.moves).toEqual([{ from: 'draft.md', fromVersion: draft, to: 'q3.md', toVersion: null, keepSource: false }])
    expect([...store.files.keys()]).toEqual(['q3.md'])
    expect(store.files.get('q3.md')?.text).toBe('# Q3 report')
    // Only the move's copy is a new version: nothing was uploaded.
    expect(store.state.uploads).toBe(uploads + 1)
    expect(store.removals).toEqual([])
  })

  it('moves a cold file in the store, and the old object stays for the mount until the container exits', async () => {
    const video = 'the bytes of a launch video'
    const store = fakeStore()
    store.files.set('media/launch.mp4', { text: video, version: 'v-cold' })
    const { post } = await running(store, async (files) => {
      for (const file of files) {
        await mkdir(dirname(join(root, file.path)), { recursive: true })
        await writeFile(join(root, file.path), video)
      }
    })
    await post('/restore', { cold: ['media/launch.mp4'], files: [{ path: 'media/launch.mp4', size: video.length, mode: 0o644, kind: 'file', version: 'v-cold' }] })
    await post('/launch')

    await rename(join(root, 'media/launch.mp4'), join(root, 'media/first-cut.mp4'))
    await post('/save')

    expect(store.moves).toEqual([{ from: 'media/launch.mp4', fromVersion: 'v-cold', to: 'media/first-cut.mp4', toVersion: null, keepSource: true }])
    expect(store.files.get('media/first-cut.mp4')?.text).toBe(video)
    expect(store.files.get('media/launch.mp4')?.text).toBe(video)
    expect(store.held.size).toBe(0)
  })

  it('uploads a file that was moved and changed in one look, and removes its old path', async () => {
    const store = fakeStore()
    const { post } = await running(store)
    await post('/launch')
    await writeFile(join(root, 'draft.md'), '# Q3 report')
    await post('/save')

    // In one step, so that no save sees only the move.
    renameSync(join(root, 'draft.md'), join(root, 'q3.md'))
    appendFileSync(join(root, 'q3.md'), 'with the numbers')
    expect((await post('/save')).status).toBe(200)

    expect(store.moves).toEqual([])
    expect([...store.files.keys()]).toEqual(['q3.md'])
    expect(store.files.get('q3.md')?.text).toBe('# Q3 reportwith the numbers')
  })

  it.each(['uploaded', 'restored', 'cold'])('keeps rewritten bytes on a rename with the same size and mtime (%s source)', async (source) => {
    const store = fakeStore()
    const stamp = new Date('2026-01-01T00:00:00Z')
    const mount = async () => { await writeFile(join(root, 'note.md'), 'old') }
    const { post } = await running(store, mount, 60_000)
    if (source === 'uploaded') {
      await mount()
      await utimes(join(root, 'note.md'), stamp, stamp)
    } else {
      store.files.set('note.md', { text: 'old', version: 'initial' })
      const files = [{ path: 'note.md', size: 3, mode: 0o644, mtimeMs: stamp.valueOf(), version: 'initial' }]
      expect((await post('/restore', { files, cold: source === 'cold' ? ['note.md'] : [] })).status).toBe(200)
    }
    await post('/launch')
    await post('/save')
    await writeFile(join(root, 'note.md'), 'new')
    await utimes(join(root, 'note.md'), stamp, stamp)
    await rename(join(root, 'note.md'), join(root, 'renamed.md'))

    expect((await post('/save')).status).toBe(200)
    expect(store.moves).toEqual([])
    expect(store.files.get('renamed.md')?.text).toBe('new')
  })

  it.each([false, true])('retains a move source until restore can see its destination, also across retries (rewritten: %s)', async (rewritten) => {
    const store = fakeStore()
    let interruptCleanup = false
    const fetch = async (url: string, init: Parameters<typeof store.fetch>[1] = {}) => {
      if (interruptCleanup && url.endsWith('/remove')) {
        const keys = JSON.parse(String(init.body)).entries.map((entry: { key: string }) => entry.key)
        if (keys.includes('note.md')) return new Response(null, { status: 503 })
      }
      return store.fetch(url, init)
    }
    // Run the real startup listing against a copy at each interruption point.
    const restored = async () => {
      const bucket = memoryR2Bucket()
      for (const [key, value] of store.files) await bucket.put(`agents/test/files/${key}`, value.text)
      const files = await new SavedWorkspace(bucket, 'test').list()
      return Object.fromEntries(files.filter((file) => file.kind === 'file').map((file) => [file.path, store.files.get(file.path)?.text]))
    }
    const { post } = await running({ ...store, fetch }, undefined, 60_000)
    await writeFile(join(root, 'note.md'), 'original')
    await writeFile(join(root, 'reports'), 'old reports')
    await post('/launch')
    await post('/save')
    await rm(join(root, 'reports'))
    await mkdir(join(root, 'reports'))
    await rename(join(root, 'note.md'), join(root, 'reports/note.md'))
    if (rewritten) await writeFile(join(root, 'reports/note.md'), 'edited note')
    const contents = rewritten ? 'edited note' : 'original'
    await writeFile(join(root, 'reports/long'), 'refused sibling')
    store.state.tooLong.add('reports/long')

    for (let attempt = 0; attempt < 2; attempt++) {
      expect((await post('/save')).status).toBe(200)
      expect(store.files.get('reports/note.md')?.text).toBe(contents)
      expect(await restored()).toEqual({ 'note.md': 'original', reports: 'old reports' })
    }
    await rm(join(root, 'reports/long'))
    interruptCleanup = true
    expect((await post('/save')).status).toBe(500)
    expect(await restored()).toEqual({ 'note.md': 'original', 'reports/note.md': contents })
    interruptCleanup = false
    expect((await post('/save')).status).toBe(200)
    expect(await restored()).toEqual({ 'reports/note.md': contents })
  })

  it('commits files moved under each other’s old paths as one group once both directories are complete', async () => {
    const { post, store } = await running(fakeStore(), undefined, 60_000)
    await writeFile(join(root, 'a'), 'first')
    await writeFile(join(root, 'b'), 'second')
    await post('/launch')
    await post('/save')
    const aVersion = store.files.get('a')?.version
    const bVersion = store.files.get('b')?.version
    await rename(join(root, 'a'), join(root, 'tmp'))
    await mkdir(join(root, 'a'))
    await rename(join(root, 'b'), join(root, 'a/note'))
    await mkdir(join(root, 'b'))
    await rename(join(root, 'tmp'), join(root, 'b/note'))
    store.state.tooLong.add('a/long')
    await writeFile(join(root, 'a/long'), 'refused')

    expect((await post('/save')).status).toBe(200)
    expect(store.deferred).toEqual([])
    await rm(join(root, 'a/long'))
    expect((await post('/save')).status).toBe(200)
    expect(store.deferred).toHaveLength(1)
    expect(store.deferred[0]).toEqual(expect.arrayContaining([{ key: 'a', version: aVersion }, { key: 'b', version: bVersion }]))
    expect(store.files.get('a/note')?.text).toBe('second')
    expect(store.files.get('b/note')?.text).toBe('first')
  })

  it('uploads a moved file and removes its old path when the store did not move it', async () => {
    const store = fakeStore()
    store.state.unmoved.add('q3.md')
    const { post } = await running(store)
    await post('/launch')
    await writeFile(join(root, 'draft.md'), '# Q3 report')
    await post('/save')

    await rename(join(root, 'draft.md'), join(root, 'q3.md'))
    expect((await post('/save')).status).toBe(200)

    expect(store.moves).toHaveLength(1)
    expect([...store.files.keys()]).toEqual(['q3.md'])
    expect(store.files.get('q3.md')?.text).toBe('# Q3 report')
  })

  it('tries a save again after the store failed it', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const { post, store } = await running()
    await post('/launch')
    store.state.failSaves = 1

    await writeFile(join(root, 'notes.md'), 'call Dana')

    await vi.waitFor(() => expect(store.files.has('notes.md')).toBe(true), { timeout: 5_000 })
  })

  it('on a stop, stops the agent, saves the last changes, and only then exits', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { post, store, agent, exits } = await running()
    await post('/launch')
    // The first save fails, so the change is seen and still waiting when the stop comes.
    store.state.failSaves = 1
    await writeFile(join(root, 'last-words.md'), 'saved on the way out')
    await vi.waitFor(() => expect(logged).toHaveBeenCalled(), { timeout: 5_000 })

    service!.stop('SIGTERM')
    // A second signal changes nothing.
    service!.stop('SIGTERM')

    await vi.waitFor(() => expect(exits).toEqual([0]), { timeout: 5_000 })
    expect(agent.signals).toEqual(['SIGTERM'])
    expect(store.files.get('last-words.md')?.text).toBe('saved on the way out')
  })

  it('saves the last changes before it exits when the agent ends by itself', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { post, store, agent, exits } = await running()
    await post('/launch')
    // The first save fails, so the change is seen and still waiting when the agent ends.
    store.state.failSaves = 1
    await writeFile(join(root, 'last-words.md'), 'written right before the crash')
    await vi.waitFor(() => expect(logged).toHaveBeenCalled(), { timeout: 5_000 })

    agent.exitCode = 1
    agent.emit('exit', 1)

    await vi.waitFor(() => expect(exits).toEqual([1]), { timeout: 5_000 })
    expect(store.files.get('last-words.md')?.text).toBe('written right before the crash')
  })

  it('says what it could not save, and exits with an error, when the store still fails after the agent stopped', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    let refusals = 0
    const store = storeWith((input, init) => {
      if (init.method !== 'PUT' || !input.endsWith('/files/export.bin')) return undefined
      refusals++
      return new Response('the file changed since it was looked at', { status: 409 })
    })
    const { post, exits } = await running(store)
    await post('/launch')
    await writeFile(join(root, 'export.bin'), 'bytes the store never keeps')
    await vi.waitFor(() => expect(refusals).toBeGreaterThan(0), { timeout: 5_000 })

    service!.stop('SIGTERM')

    await vi.waitFor(() => expect(exits).toEqual([1]), { timeout: 5_000 })
    expect(logged).toHaveBeenCalledWith('[cf-workspace-server] saving the last changes failed:', expect.objectContaining({ message: expect.stringContaining('export.bin') }))
  })

  it('fails the save before a stop when the store did not keep a file that has not changed', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const store = storeWith((input, init) => (init.method === 'PUT' && input.endsWith('/files/notes.md') ? new Response('the file changed since it was looked at', { status: 409 }) : undefined))
    const { post } = await running(store)
    await post('/launch')
    await writeFile(join(root, 'notes.md'), 'call Dana')

    const response = await post('/save')

    expect(response.status).toBe(500)
    expect(await response.text()).toContain('notes.md')
  })

  it('keeps a folder in the store until the file that replaces it is stored', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    let away = false
    const store = storeWith((input, init) => (away && init.method === 'PUT' && input.endsWith('/files/notes') ? new Response('the store is away', { status: 503 }) : undefined))
    const { post } = await running(store)
    await post('/launch')
    await mkdir(join(root, 'notes'))
    await writeFile(join(root, 'notes/monday.md'), 'call Dana')
    await post('/save')
    expect([...store.files.keys()].sort()).toEqual(['notes/', 'notes/monday.md'])

    away = true
    // In one step, so that no save sees the folder gone with nothing in its place.
    rmSync(join(root, 'notes'), { recursive: true })
    writeFileSync(join(root, 'notes'), 'now a file')
    expect((await post('/save')).status).toBe(500)
    expect([...store.files.keys()].sort()).toEqual(['notes/', 'notes/monday.md'])

    away = false
    await vi.waitFor(() => expect([...store.files.keys()]).toEqual(['notes']), { timeout: 5_000 })
    expect(store.files.get('notes')?.text).toBe('now a file')
  })

  it('keeps a moved file at its old path in the store when the store cannot hold its new path', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const store = fakeStore()
    store.state.tooLong.add('archive/q3.md')
    const { post } = await running(store)
    await post('/launch')
    await writeFile(join(root, 'draft.md'), '# Q3 report')
    await mkdir(join(root, 'archive'))
    await post('/save')

    await rename(join(root, 'draft.md'), join(root, 'archive/q3.md'))
    expect((await post('/save')).status).toBe(200)
    expect(store.files.get('draft.md')?.text).toBe('# Q3 report')

    // A later save does not remove it either.
    expect((await post('/save')).status).toBe(200)
    expect([...store.files.keys()].sort()).toEqual(['archive/', 'draft.md'])
  })

  it('waits for the uploads of a save that failed before it saves again', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    let failed = false
    let uploads = 0
    let uploading = 0
    let overlapped = false
    const store = storeWith(async (input, init) => {
      if (init.method !== 'PUT') return undefined
      if (input.endsWith('/files/notes.md') && !failed) {
        failed = true
        return new Response('the store is away', { status: 503 })
      }
      if (!input.endsWith('/files/report.md')) return undefined
      overlapped ||= uploading > 0
      uploading++
      // The first upload is still on its way when the save it belongs to has failed.
      if (uploads++ === 0) await new Promise((resolve) => setTimeout(resolve, 300))
      uploading--
      return undefined
    })
    const { post } = await running(store)
    await post('/launch')
    writeFileSync(join(root, 'notes.md'), 'call Dana')
    writeFileSync(join(root, 'report.md'), '# Q3 report')

    await vi.waitFor(() => expect([...store.files.keys()].sort()).toEqual(['notes.md', 'report.md']), { timeout: 5_000 })
    expect(overlapped).toBe(false)
  })

  it('removes each entry as the version the store gave it, and a restored one as the version the restore named', async () => {
    const store = fakeStore()
    store.files.set('reports/q3.md', { text: '# Q3 report' })
    const { post } = await running(store)
    await post('/restore', { files: [{ path: 'reports/q3.md', size: 11, mode: 0o644, kind: 'file', version: 'v-restored' }] })
    await post('/launch')
    await writeFile(join(root, 'notes.md'), 'call Dana')
    await post('/save')
    const saved = store.files.get('notes.md')?.version

    await rm(join(root, 'notes.md'))
    await rm(join(root, 'reports'), { recursive: true })
    expect((await post('/save')).status).toBe(200)

    expect(store.removals).toEqual(expect.arrayContaining([{ key: 'notes.md', version: saved }, { key: 'reports/q3.md', version: 'v-restored' }]))
    expect(store.files.size).toBe(0)
  })

  it('keeps the file a folder replaces while an entry under the folder cannot be stored', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const store = storeWith((input, init) => (init.method === 'PUT' && input.endsWith('/files/plan/archive.md') ? new Response('the path is too long to save', { status: 400 }) : undefined))
    const { post } = await running(store)
    await post('/launch')
    await writeFile(join(root, 'plan'), 'one file')
    await post('/save')

    // In one step, so that no save sees the file gone with nothing in its place.
    rmSync(join(root, 'plan'))
    mkdirSync(join(root, 'plan'))
    writeFileSync(join(root, 'plan/week.md'), 'ship the report')
    writeFileSync(join(root, 'plan/archive.md'), 'last quarter')
    expect((await post('/save')).status).toBe(200)

    expect([...store.files.keys()].sort()).toEqual(['plan', 'plan/', 'plan/week.md'])
    expect(store.files.get('plan')?.text).toBe('one file')
  })

  it('removes the file a folder replaced once the entry under the folder that the store refused is gone', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const store = storeWith((input, init) => (init.method === 'PUT' && input.endsWith('/files/plan/archive.md') ? new Response('the path is too long to save', { status: 400 }) : undefined))
    const { post } = await running(store)
    await post('/launch')
    await writeFile(join(root, 'plan'), 'one file')
    await post('/save')
    rmSync(join(root, 'plan'))
    mkdirSync(join(root, 'plan'))
    writeFileSync(join(root, 'plan/week.md'), 'ship the report')
    writeFileSync(join(root, 'plan/archive.md'), 'last quarter')
    await post('/save')
    expect(store.files.get('plan')?.text).toBe('one file')

    await rm(join(root, 'plan/archive.md'))
    expect((await post('/save')).status).toBe(200)

    expect([...store.files.keys()].sort()).toEqual(['plan/', 'plan/week.md'])
  })

  it('removes a deleted file although the store refused another path in the same save', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const store = storeWith((input, init) => (init.method === 'PUT' && input.endsWith('/files/archive.md') ? new Response('the path is too long to save', { status: 400 }) : undefined))
    const { post } = await running(store)
    await post('/launch')
    await writeFile(join(root, 'notes.md'), 'call Dana')
    await post('/save')

    rmSync(join(root, 'notes.md'))
    writeFileSync(join(root, 'archive.md'), 'last quarter')
    expect((await post('/save')).status).toBe(200)

    expect([...store.files.keys()]).toEqual([])
  })

  it('keeps the old copy of a file moved to a path the store cannot hold, also through a save that failed', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    let away = true
    const store = storeWith((input, init) => {
      if (init.method !== 'PUT') return undefined
      if (input.endsWith('/files/notes.md') && away) {
        away = false
        return new Response('the store is away', { status: 503 })
      }
      return undefined
    })
    store.state.tooLong.add('archive/q3.md')
    const { post } = await running(store)
    await post('/launch')
    await writeFile(join(root, 'draft.md'), '# Q3 report')
    await mkdir(join(root, 'archive'))
    await post('/save')

    await rename(join(root, 'draft.md'), join(root, 'archive/q3.md'))
    await writeFile(join(root, 'notes.md'), 'call Dana')
    await post('/save')
    await post('/save')

    expect(store.files.get('draft.md')?.text).toBe('# Q3 report')
    expect(store.files.get('notes.md')?.text).toBe('call Dana')
  })

  it('keeps the old copy of a file moved to a path the store cannot hold when a folder takes its place', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const store = fakeStore()
    store.state.tooLong.add('archive/plan.md')
    const { post } = await running(store)
    await post('/launch')
    await writeFile(join(root, 'plan'), 'the plan')
    await mkdir(join(root, 'archive'))
    await post('/save')

    // In one step, so that no save sees the file gone with nothing in its place.
    renameSync(join(root, 'plan'), join(root, 'archive/plan.md'))
    mkdirSync(join(root, 'plan'))
    writeFileSync(join(root, 'plan/week.md'), 'ship the report')
    expect((await post('/save')).status).toBe(200)

    expect(store.files.get('plan')?.text).toBe('the plan')
  })

  it('saves a file again when it was rewritten at the same size during its upload', async () => {
    const store = fakeStore()
    let rewritten = false
    // The store keeps the bytes it read, then the file is rewritten in place before the answer.
    const fetch = async (input: string, init: Parameters<typeof store.fetch>[1] = {}) => {
      const response = await store.fetch(input, init)
      if (init.method === 'PUT' && input.endsWith('/files/state.db') && response.ok && !rewritten) {
        rewritten = true
        writeFileSync(join(root, 'state.db'), 'BBBBBBBB')
      }
      return response
    }
    const { post } = await running({ ...store, fetch })
    // Written before the launch, so the save before a stop is the first to upload it.
    writeFileSync(join(root, 'state.db'), 'AAAAAAAA')
    await post('/launch')

    expect((await post('/save')).status).toBe(200)

    expect(store.files.get('state.db')?.text).toBe('BBBBBBBB')
  })

  it('saves a path that became a folder before its upload read it as the folder', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const store = fakeStore()
    let swapped = false
    // Before the upload opens the file, the path becomes a folder.
    const fetch = async (input: string, init: Parameters<typeof store.fetch>[1] = {}) => {
      if (init.method === 'PUT' && input.endsWith('/files/notes') && !swapped) {
        swapped = true
        rmSync(join(root, 'notes'))
        mkdirSync(join(root, 'notes'))
        writeFileSync(join(root, 'notes/monday.md'), 'call Dana')
      }
      return store.fetch(input, init)
    }
    const { post } = await running({ ...store, fetch })
    writeFileSync(join(root, 'notes'), 'one file')
    await post('/launch')

    expect((await post('/save')).status).toBe(200)

    expect([...store.files.keys()].sort()).toEqual(['notes/', 'notes/monday.md'])
  })

  it.each([false, true])('removes the committed file version when a folder replaces it before the PUT reply (previous upload: %s)', async (previous) => {
    const store = fakeStore()
    let replace = false
    let version: string | null = null
    const fetch = async (input: string, init: Parameters<typeof store.fetch>[1] = {}) => {
      const response = await store.fetch(input, init)
      if (replace && init.method === 'PUT' && input.endsWith('/files/report') && response.ok) {
        replace = false
        version = response.headers.get('x-version')
        rmSync(join(root, 'report'))
        mkdirSync(join(root, 'report'))
        writeFileSync(join(root, 'report/actual.md'), 'new content')
      }
      return response
    }
    const { post } = await running({ ...store, fetch }, undefined, 60_000)
    await post('/launch')
    if (previous) {
      await writeFile(join(root, 'report'), 'first upload')
      expect((await post('/save')).status).toBe(200)
    }
    replace = true
    await writeFile(join(root, 'report'), 'last upload before the folder')
    expect((await post('/save')).status).toBe(200)
    expect(version).toBeTruthy()
    expect(store.removals).toContainEqual({ key: 'report', version })
    expect([...store.files.keys()].sort()).toEqual(['report/', 'report/actual.md'])
    expect(store.files.get('report/actual.md')?.text).toBe('new content')
  })

  it('uploads the renamed bytes after the destination PUT reply was lost', async () => {
    const store = fakeStore()
    let loseReply = true
    const fetch = async (input: string, init: Parameters<typeof store.fetch>[1] = {}) => {
      const response = await store.fetch(input, init)
      if (loseReply && init.method === 'PUT' && input.endsWith('/files/dest') && response.ok) {
        loseReply = false
        throw new Error('lost PUT reply')
      }
      return response
    }
    const { post } = await running({ ...store, fetch }, undefined, 60_000)
    await post('/launch')
    await writeFile(join(root, 'source'), 'important')
    expect((await post('/save')).status).toBe(200)
    await writeFile(join(root, 'dest'), 'temporary')
    expect((await post('/save')).status).toBe(500)
    await rename(join(root, 'source'), join(root, 'dest'))
    expect((await post('/save')).status).toBe(200)
    expect(store.moves).toHaveLength(1)
    expect([...store.files.keys()]).toEqual(['dest'])
    expect(store.files.get('dest')?.text).toBe('important')
  })

  it('starts no batch beside the last save before an exit', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    let flushing = false
    let lastSaveDone = false
    let early = false
    const store = storeWith(async (input, init) => {
      if (init.method !== 'PUT' || !flushing) return undefined
      if (input.endsWith('/files/slow.md')) {
        // A process that outlived the agent writes while the last save runs.
        writeFileSync(join(root, 'late.md'), 'written during the last save')
        await new Promise((resolve) => setTimeout(resolve, 400))
        lastSaveDone = true
      } else if (input.endsWith('/files/late.md') && !lastSaveDone) early = true
      return undefined
    })
    const { post, exits } = await running(store)
    await post('/launch')
    // Saves fail until the stop, so the change is still waiting when it comes.
    store.state.failSaves = 1_000
    await writeFile(join(root, 'slow.md'), 'saved on the way out')
    await vi.waitFor(() => expect(logged).toHaveBeenCalled(), { timeout: 5_000 })

    store.state.failSaves = 0
    flushing = true
    service!.stop('SIGTERM')

    await vi.waitFor(() => expect(exits).toEqual([0]), { timeout: 5_000 })
    expect(store.files.get('slow.md')?.text).toBe('saved on the way out')
    expect(early).toBe(false)
  })

  it('fails the save before a stop while a file keeps changing as it is uploaded', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    // Each upload of the log is refused, and the log grows meanwhile: it is never saved as it is.
    const store = storeWith((input, init) => {
      if (init.method !== 'PUT' || !input.endsWith('/files/build.log')) return undefined
      appendFileSync(join(root, 'build.log'), 'another line\n')
      return new Response('the file changed since it was looked at', { status: 409 })
    })
    const { post } = await running(store)
    await post('/launch')
    writeFileSync(join(root, 'build.log'), 'first line\n')

    const response = await post('/save')

    expect(response.status).toBe(500)
    expect(await response.text()).toContain('build.log')
  })

  it('exits at once on a stop before the agent was launched', async () => {
    const { exits } = await running()
    service!.stop('SIGTERM')
    expect(exits).toEqual([0])
  })
})

describe('the cf-workspace-server appending to a file', () => {
  const append = (origin: string, path: string, body: string) => fetch(`${origin}/append?path=${encodeURIComponent(path)}`, { method: 'POST', body })

  it('appends to the end of a file, makes it and its folders when missing, and refuses a folder or a path outside the workspace', async () => {
    const { origin } = await running()
    await writeFile(join(root, 'session.jsonl'), '{"turn":1}\n')

    expect((await append(origin, 'session.jsonl', '{"turn":2}\n')).status).toBe(200)
    expect(await readFile(join(root, 'session.jsonl'), 'utf8')).toBe('{"turn":1}\n{"turn":2}\n')

    expect((await append(origin, 'voice/2026/notes.txt', 'hello')).status).toBe(200)
    expect(await readFile(join(root, 'voice/2026/notes.txt'), 'utf8')).toBe('hello')

    expect((await append(origin, 'voice', 'x')).status).toBe(409)
    expect((await append(origin, '../outside.txt', 'x')).status).toBe(400)
  })

  it('keeps every line of appends made at the same time', async () => {
    const { origin } = await running()
    const lines = Array.from({ length: 20 }, (_, i) => `{"line":${i}}\n`)

    await Promise.all(lines.map((line) => append(origin, 'session.jsonl', line)))

    const saved = (await readFile(join(root, 'session.jsonl'), 'utf8')).split('\n').filter(Boolean)
    expect(saved.sort()).toEqual(lines.map((line) => line.trim()).sort())
  })
})

describe('the cf-workspace-server with a pack', () => {
  // The next container, on a disk of its own and the same store.
  async function nextContainer(...args: Parameters<typeof running>) {
    service?.close()
    await new Promise((resolve) => (server ? server.close(resolve) : resolve(undefined)))
    await rm(root, { recursive: true, force: true })
    return running(...args)
  }
  const writeMounted = (paths: string[], bytes: string) => async (files: Array<{ path: string }>) => {
    for (const file of files) {
      paths.push(file.path)
      await mkdir(dirname(join(root, file.path)), { recursive: true })
      await writeFile(join(root, file.path), bytes)
    }
  }

  it('packs the workspace on a clean stop, and the next container restores it from the pack without reading a file from the store', async () => {
    const store = fakeStore()
    store.files.set('reports/q3.md', { text: '# Q3 report', version: 'v-q3' })
    store.files.set('latest.md', { text: '', link: 'reports/q3.md', version: 'v-link' })
    store.files.set('drafts/', { text: '', version: 'v-drafts' })
    store.files.set('reports/', { text: '', version: 'v-reports' })
    // A time with milliseconds: the pack keeps it whole, as a restore file by file does.
    const changedAt = Date.UTC(2026, 9, 22, 12) + 345
    const first = await running(store)
    await first.post('/restore', { files: [
      { path: 'reports', size: 0, mode: 0o755, kind: 'dir', version: 'v-reports' },
      { path: 'reports/q3.md', size: 11, mode: 0o600, mtimeMs: changedAt, kind: 'file', version: 'v-q3' },
      { path: 'latest.md', size: 0, mode: 0o777, kind: 'symlink', target: 'reports/q3.md', version: 'v-link' },
      { path: 'drafts', size: 0, mode: 0o755, kind: 'dir', version: 'v-drafts' },
    ] })
    await first.post('/launch')
    await writeFile(join(root, 'notes.md'), '# Notes')
    await vi.waitFor(() => expect(store.files.get('notes.md')?.text).toBe('# Notes'), { timeout: 5_000 })

    service!.stop('SIGTERM')
    await vi.waitFor(() => expect(first.exits).toEqual([0]), { timeout: 10_000 })
    expect(store.seals).toEqual([{ generation: expect.any(String), stale: [] }])

    let filesRead = 0
    const counting = { ...store, fetch: async (input: string, init?: Parameters<typeof store.fetch>[1]) => {
      if (new URL(input).pathname.startsWith('/files/') && (init?.method ?? 'GET') === 'GET') filesRead++
      return store.fetch(input, init)
    } }
    const next = await nextContainer(counting)
    const restored = await next.post('/restore-pack', { generation: store.seals[0].generation, changed: [], files: [], cold: [] })

    expect(await restored.json()).toEqual({ summary: 'unpacked 5 entries; restored 0 from the store; kept 0 in the store' })
    expect(filesRead).toBe(0)
    expect(await readFile(join(root, 'reports/q3.md'), 'utf8')).toBe('# Q3 report')
    expect(await readFile(join(root, 'notes.md'), 'utf8')).toBe('# Notes')
    const q3 = await stat(join(root, 'reports/q3.md'))
    expect([q3.mode & 0o777, q3.mtimeMs]).toEqual([0o600, changedAt])
    expect(await readlink(join(root, 'latest.md'))).toBe('reports/q3.md')
    expect((await lstat(join(root, 'drafts'))).isDirectory()).toBe(true)
    // Once launched, the pack is checked against the store, and a save finds nothing to store.
    const uploads = store.state.uploads
    await next.post('/launch')
    await next.post('/save')
    expect(store.state.uploads).toBe(uploads)
  })

  it('tries the pack once more in the same container when its download breaks part way', async () => {
    const store = fakeStore()
    store.files.set('reports/q3.md', { text: '# Q3 report', version: 'v-q3' })
    store.files.set('reports/', { text: '', version: 'v-reports' })
    const first = await running(store)
    await first.post('/restore', { files: [
      { path: 'reports', size: 0, mode: 0o755, kind: 'dir', version: 'v-reports' },
      { path: 'reports/q3.md', size: 11, mode: 0o600, kind: 'file', version: 'v-q3' },
    ] })
    await first.post('/launch')
    await writeFile(join(root, 'notes.md'), '# Notes')
    await vi.waitFor(() => expect(store.files.get('notes.md')?.text).toBe('# Notes'), { timeout: 5_000 })
    service!.stop('SIGTERM')
    await vi.waitFor(() => expect(first.exits).toEqual([0]), { timeout: 10_000 })
    const { generation } = store.seals[0]

    let packReads = 0
    const breaking = { ...store, fetch: async (input: string, init?: Parameters<typeof store.fetch>[1]) => {
      if (new URL(input).pathname === `/pack/${generation}.tar.zst` && ++packReads === 1) {
        const bytes = store.packs.get(`${generation}.tar.zst`)!
        // Half of the pack arrives, then the connection drops.
        return new Response(new ReadableStream({ start(controller) {
          controller.enqueue(bytes.slice(0, bytes.length >> 1))
          controller.error(new Error('connection reset'))
        } }))
      }
      return store.fetch(input, init)
    } }
    const next = await nextContainer(breaking)
    const restored = await next.post('/restore-pack', { generation, changed: [], files: [], cold: [] })

    expect(restored.status).toBe(200)
    expect(await restored.json()).toEqual({
      summary: 'unpacked 3 entries; restored 0 from the store; kept 0 in the store',
      firstError: expect.stringMatching(/^unpacking stopped after \d+ bytes of the pack/),
    })
    expect(packReads).toBe(2)
    expect(await readFile(join(root, 'reports/q3.md'), 'utf8')).toBe('# Q3 report')
    expect(await readFile(join(root, 'notes.md'), 'utf8')).toBe('# Notes')
  })

  it('names with each save the version it restored at the path, and the version it saved there after that', async () => {
    const store = fakeStore()
    store.files.set('notes.md', { text: '# Notes', version: 'v-notes' })
    const first = await running(store)
    await first.post('/restore', { files: [{ path: 'notes.md', size: 7, mode: 0o644, kind: 'file', version: 'v-notes' }] })
    await first.post('/launch')

    await writeFile(join(root, 'notes.md'), '# Notes, day 2')
    await vi.waitFor(() => expect(store.files.get('notes.md')?.text).toBe('# Notes, day 2'), { timeout: 5_000 })
    const day2 = store.files.get('notes.md')!.version
    await writeFile(join(root, 'notes.md'), '# Notes, day 3')
    await vi.waitFor(() => expect(store.files.get('notes.md')?.text).toBe('# Notes, day 3'), { timeout: 5_000 })
    await writeFile(join(root, 'ideas.md'), '# Ideas')
    await vi.waitFor(() => expect(store.files.get('ideas.md')?.text).toBe('# Ideas'), { timeout: 5_000 })

    // A new file names no version: there is none to expect.
    expect(store.expected).toEqual([
      { key: 'notes.md', expected: 'v-notes', found: 'v-notes' },
      { key: 'notes.md', expected: day2, found: day2 },
    ])
  })

  it('names the restored version when R2 holds another, so the store can report the old copy the start restored', async () => {
    const store = fakeStore()
    // R2 holds a newer notes.md than the one this start restored.
    store.files.set('notes.md', { text: '# Notes, edited while asleep', version: 'v-new' })
    const first = await running(store)
    await first.post('/restore', { files: [{ path: 'notes.md', size: 28, mode: 0o644, kind: 'file', version: 'v-old' }] })
    await first.post('/launch')

    await writeFile(join(root, 'notes.md'), '# Notes, day 2')
    await vi.waitFor(() => expect(store.files.get('notes.md')?.text).toBe('# Notes, day 2'), { timeout: 5_000 })

    expect(store.expected).toEqual([{ key: 'notes.md', expected: 'v-old', found: 'v-new' }])
  })

  it('ends a pack download that stops sending bytes, and the retry restores the files', async () => {
    const store = fakeStore()
    store.files.set('reports/q3.md', { text: '# Q3 report', version: 'v-q3' })
    store.files.set('reports/', { text: '', version: 'v-reports' })
    const first = await running(store)
    await first.post('/restore', { files: [
      { path: 'reports', size: 0, mode: 0o755, kind: 'dir', version: 'v-reports' },
      { path: 'reports/q3.md', size: 11, mode: 0o600, kind: 'file', version: 'v-q3' },
    ] })
    await first.post('/launch')
    await writeFile(join(root, 'notes.md'), '# Notes')
    await vi.waitFor(() => expect(store.files.get('notes.md')?.text).toBe('# Notes'), { timeout: 5_000 })
    service!.stop('SIGTERM')
    await vi.waitFor(() => expect(first.exits).toEqual([0]), { timeout: 10_000 })
    const { generation } = store.seals[0]

    let packReads = 0
    const stalling = { ...store, fetch: async (input: string, init?: Parameters<typeof store.fetch>[1]) => {
      if (new URL(input).pathname === `/pack/${generation}.tar.zst` && ++packReads === 1) {
        const bytes = store.packs.get(`${generation}.tar.zst`)!
        // Half of the pack arrives, then the connection goes quiet without closing.
        return new Response(new ReadableStream({ start(controller) { controller.enqueue(bytes.slice(0, bytes.length >> 1)) } }))
      }
      return store.fetch(input, init)
    } }
    const next = await nextContainer(stalling, undefined, 20, 300)
    const restored = await next.post('/restore-pack', { generation, changed: [], files: [], cold: [] })

    expect(await restored.json()).toEqual({
      summary: 'unpacked 3 entries; restored 0 from the store; kept 0 in the store',
      firstError: expect.stringContaining('no bytes of the pack arrived for 300 ms'),
    })
    expect(packReads).toBe(2)
    expect(await readFile(join(root, 'notes.md'), 'utf8')).toBe('# Notes')
  })

  it('packs only what the agent object keeps on the disk, takes the changed paths from the store, and leaves in it what the object names cold', async () => {
    const store = fakeStore()
    const video = 'the bytes of a launch video'
    store.files.set('notes.md', { text: '# Notes', version: 'v-notes' })
    store.files.set('reports/q3.md', { text: '# Q3 report', version: 'v-q3' })
    store.files.set('data/leads.csv', { text: 'name\nDana\n', version: 'v-leads' })
    store.files.set('media/launch.mp4', { text: video, version: 'v-video' })
    // The agent's object leaves the video out of the pack.
    store.state.planCold.add('media/launch.mp4')
    const first = await running(store)
    await first.post('/restore', { files: [
      { path: 'notes.md', size: 7, mode: 0o644, kind: 'file', version: 'v-notes' },
      { path: 'reports/q3.md', size: 11, mode: 0o644, kind: 'file', version: 'v-q3' },
      { path: 'data/leads.csv', size: 10, mode: 0o644, kind: 'file', version: 'v-leads' },
      { path: 'media/launch.mp4', size: video.length, mode: 0o644, kind: 'file', version: 'v-video' },
    ] })
    await first.post('/launch')
    service!.stop('SIGTERM')
    await vi.waitFor(() => expect(first.exits).toEqual([0]), { timeout: 10_000 })
    const manifest = JSON.parse(Buffer.from(store.packs.get(`${store.seals[0].generation}.json`)!).toString()) as { entries: Array<{ path: string; packed: boolean }> }
    expect(manifest.entries.filter((entry) => !entry.packed).map((entry) => entry.path)).toEqual(['media/launch.mp4'])
    // While the agent sleeps, notes.md is uploaded again and reports is removed.
    store.files.set('notes.md', { text: '# Notes v2', version: 'v-asleep' })
    store.files.delete('reports/q3.md')

    const mounted: string[] = []
    const next = await nextContainer(store, writeMounted(mounted, video))
    // This start the object also leaves leads.csv in the store, although the pack holds it.
    const restored = await next.post('/restore-pack', {
      generation: store.seals[0].generation,
      changed: ['notes.md', 'reports'],
      files: [{ path: 'notes.md', size: 10, mode: 0o644, kind: 'file', version: 'v-asleep' }],
      cold: ['data/leads.csv', 'media/launch.mp4'],
    })

    expect(await restored.json()).toEqual({ summary: 'unpacked 2 entries; restored 1 from the store; kept 2 in the store' })
    expect(mounted).toEqual(['data/leads.csv', 'media/launch.mp4'])
    // The mount's bytes, not the pack's: the unpack left the file out.
    expect(await readFile(join(root, 'data/leads.csv'), 'utf8')).toBe(video)
    expect(await readFile(join(root, 'notes.md'), 'utf8')).toBe('# Notes v2')
    await expect(lstat(join(root, 'reports'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('plans the pack over every saved file, and restores from the store a file the pack does not hold that this start keeps on the disk', async () => {
    const store = fakeStore()
    const video = 'the bytes of a launch video'
    store.files.set('notes.md', { text: '# Notes', version: 'v-notes' })
    store.files.set('media/launch.mp4', { text: video, version: 'v-video' })
    let planned: string[] = []
    const planning = { ...store, fetch: async (input: string, init?: Parameters<typeof store.fetch>[1]) => {
      if (new URL(input).pathname === '/pack/plan') planned = (JSON.parse(String(init?.body)) as { files: Array<{ path: string }> }).files.map((file) => file.path)
      return store.fetch(input, init)
    } }
    // This container keeps the video in the store.
    const first = await running(planning, writeMounted([], video))
    await first.post('/restore', { cold: ['media/launch.mp4'], files: [
      { path: 'notes.md', size: 7, mode: 0o644, kind: 'file', version: 'v-notes' },
      { path: 'media/launch.mp4', size: video.length, mode: 0o644, kind: 'file', version: 'v-video' },
    ] })
    await first.post('/launch')
    service!.stop('SIGTERM')
    await vi.waitFor(() => expect(first.exits).toEqual([0]), { timeout: 10_000 })
    // The video takes its part of the disk in the plan, as it does at a start.
    expect(planned.sort()).toEqual(['media/launch.mp4', 'notes.md'])
    const manifest = JSON.parse(Buffer.from(store.packs.get(`${store.seals[0].generation}.json`)!).toString()) as { entries: Array<{ path: string; packed: boolean }> }
    expect(manifest.entries.filter((entry) => !entry.packed).map((entry) => entry.path)).toEqual(['media/launch.mp4'])

    // The next start keeps the video on the disk: it comes from the store, not through the mount.
    const mounted: string[] = []
    const next = await nextContainer(store, writeMounted(mounted, 'the bytes of the mount'))
    const restored = await next.post('/restore-pack', { generation: store.seals[0].generation, changed: [], files: [], cold: [] })

    expect(await restored.json()).toEqual({ summary: 'unpacked 2 entries; restored 1 from the store; kept 0 in the store' })
    expect(mounted).toEqual([])
    expect(await readFile(join(root, 'media/launch.mp4'), 'utf8')).toBe(video)
  })

  it('leaves out of the unpack cold files whose names end in a space or hold a line break', async () => {
    const store = fakeStore()
    store.files.set('draft ', { text: '# Draft', version: 'v-draft' })
    store.files.set('two\nlines.md', { text: '# Two', version: 'v-two' })
    store.files.set('notes.md', { text: '# Notes', version: 'v-notes' })
    const first = await running(store)
    await first.post('/restore', { files: [
      { path: 'draft ', size: 7, mode: 0o644, kind: 'file', version: 'v-draft' },
      { path: 'two\nlines.md', size: 5, mode: 0o644, kind: 'file', version: 'v-two' },
      { path: 'notes.md', size: 7, mode: 0o644, kind: 'file', version: 'v-notes' },
    ] })
    await first.post('/launch')
    service!.stop('SIGTERM')
    await vi.waitFor(() => expect(first.exits).toEqual([0]), { timeout: 10_000 })

    const next = await nextContainer(store, writeMounted([], 'the bytes of the mount'))
    const restored = await next.post('/restore-pack', { generation: store.seals[0].generation, changed: [], files: [], cold: ['draft ', 'notes.md', 'two\nlines.md'] })

    expect(await restored.json()).toEqual({ summary: 'unpacked 0 entries; restored 0 from the store; kept 3 in the store' })
    for (const name of ['draft ', 'notes.md', 'two\nlines.md']) expect(await readFile(join(root, name), 'utf8')).toBe('the bytes of the mount')
  })

  it('leaves out of the pack a changed cold file, whose version the store gives only after the exit', async () => {
    const store = fakeStore()
    const video = 'the bytes of a launch video'
    const { post, exits } = await running(store, writeMounted([], video))
    await post('/restore', { cold: ['media/launch.mp4'], files: [{ path: 'media/launch.mp4', size: video.length, mode: 0o644, kind: 'file', version: 'v-video' }] })
    await post('/launch')
    await writeFile(join(root, 'media/launch.mp4'), 'a new cut')
    await vi.waitFor(() => expect(store.held.get('media/launch.mp4')?.text).toBe('a new cut'), { timeout: 5_000 })

    service!.stop('SIGTERM')
    await vi.waitFor(() => expect(exits).toEqual([0]), { timeout: 10_000 })

    expect(store.seals[0].stale).toEqual(['media/launch.mp4'])
    const manifest = JSON.parse(Buffer.from(store.packs.get(`${store.seals[0].generation}.json`)!).toString()) as { entries: Array<{ path: string }> }
    expect(manifest.entries.map((entry) => entry.path)).toEqual(['media'])
  })

  it('exits cleanly without a seal when the pack cannot be stored', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    const store = storeWith((input, init) => (init.method === 'PUT' && new URL(input).pathname.endsWith('.tar.zst') ? new Response('R2 is away', { status: 503 }) : undefined))
    const { post, exits } = await running(store)
    await post('/launch')

    service!.stop('SIGTERM')

    await vi.waitFor(() => expect(exits).toEqual([0]), { timeout: 10_000 })
    expect(store.seals).toEqual([])
    expect(logged).toHaveBeenCalledWith(expect.stringContaining('packing the workspace failed'), expect.objectContaining({ message: 'storing the pack: 503' }))
  })
})
