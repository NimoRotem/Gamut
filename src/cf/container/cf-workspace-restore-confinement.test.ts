import { afterEach, describe, expect, it, vi } from 'vitest'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { lstat, mkdtemp, readFile, readlink, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createWorkspaceService } from './cf-workspace-service.mjs'

// The store keys a restore names come from the agent's R2 index. A key that is not a plain path
// inside the workspace, or that sits under a saved link, must not be written where it points.

let base: string
let root: string
let server: http.Server | undefined
let service: ReturnType<typeof createWorkspaceService> | undefined

afterEach(async () => {
  service?.close()
  await new Promise((resolve) => (server ? server.close(resolve) : resolve(undefined)))
  server = undefined
  await rm(base, { recursive: true, force: true })
  vi.restoreAllMocks()
})

/** A workspace at `<base>/ws` with a store that holds `bytes` at every key. */
async function running() {
  base = await mkdtemp(join(tmpdir(), 'cf-restore-confinement-'))
  root = join(base, 'ws')
  const store = async () => new Response('bytes')
  service = createWorkspaceService({ workspace: root, store: 'http://workspace.internal', launch: () => { throw new Error('not launched') }, exit: () => {}, mountCold: async () => {}, fetch: store as unknown as typeof fetch })
  server = http.createServer(service.handle)
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return (body: unknown) => fetch(`${origin}/restore`, { method: 'POST', body: JSON.stringify(body) })
}

describe('the cf-workspace-server restoring saved entries', () => {
  it('leaves out saved entries whose path is not inside the workspace', async () => {
    const restore = await running()
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const outside = join(base, 'outside')
    const response = await restore({ files: [
      { path: '../escaped', size: 5, mode: 0o644, kind: 'file' },
      { path: 'a/../../escaped-2', size: 5, mode: 0o644, kind: 'file' },
      { path: `${outside}/abs.txt`, size: 5, mode: 0o644, kind: 'file' },
      { path: '../escaped-dir', size: 0, mode: 0o755, kind: 'dir' },
      { path: '../escaped-link', size: 0, mode: 0o777, kind: 'symlink', target: '/etc/passwd' },
      { path: './dot.md', size: 5, mode: 0o644, kind: 'file' },
      { path: 'reports/q3.md', size: 5, mode: 0o644, kind: 'file' },
    ] })
    expect(response.status).toBe(200)
    expect(await readFile(join(root, 'reports/q3.md'), 'utf8')).toBe('bytes')
    for (const name of ['escaped', 'escaped-2', 'escaped-dir', 'escaped-link']) {
      await expect(lstat(join(base, name))).rejects.toMatchObject({ code: 'ENOENT' })
    }
    await expect(lstat(join(root, outside, 'abs.txt'))).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(lstat(join(root, 'dot.md'))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(errors.mock.calls.flat().join('\n')).toContain('not a path inside the workspace')
  })

  it('restores a saved link to a folder outside, but writes nothing through it', async () => {
    const restore = await running()
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const outside = await mkdtemp(join(base, 'outside-'))
    // The link first, then a file under it, as two restores so the link is there when the file comes.
    expect((await restore({ files: [{ path: 'out', size: 0, mode: 0o777, kind: 'symlink', target: outside }] })).status).toBe(200)
    expect((await restore({ files: [{ path: 'out/planted.txt', size: 5, mode: 0o644, kind: 'file' }] })).status).toBe(200)
    expect(await readlink(join(root, 'out'))).toBe(outside)
    await expect(lstat(join(outside, 'planted.txt'))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(errors.mock.calls.flat().join('\n')).toContain('under the saved link out')
  })

  it('leaves out a file listed under a link in the same restore', async () => {
    const restore = await running()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const outside = await mkdtemp(join(base, 'outside-'))
    const response = await restore({ files: [
      { path: 'out', size: 0, mode: 0o777, kind: 'symlink', target: outside },
      { path: 'out/planted.txt', size: 5, mode: 0o644, kind: 'file' },
    ] })
    expect(response.status).toBe(200)
    await expect(lstat(join(outside, 'planted.txt'))).rejects.toMatchObject({ code: 'ENOENT' })
  })
})
