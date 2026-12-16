import Database from 'better-sqlite3'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { inactivityTimeoutMs, AgentDurableObject, bridgeWebSocket, restoreBudgetMs, serveWorkspaceRequest } from './cloudflare-agent'
import type { CloudflareAgentActorDO } from './cloudflare-agent-actor-do'
import { heldObjectActor, objectActor } from './object-actors'
import { SavedWorkspace, linkTarget, type ListedObject } from '../lib/saved-workspace'
import { createObjectSessionIndexStorage } from '../lib/object-session-index-storage'
import type { Env } from '../index'
import { captureException } from '@shared/lib/error-reporting'
import { describeFileOpsContract } from '@shared/lib/agent-actor/testing/file-ops-contract'
import { createCloudflareFileOps } from '../cloudflare-file-ops'
import { sleepingStoreOn } from '../cloudflare-container-control'
import { coldFiles } from '../container/workspace-restore.mjs'
import { memoryR2Bucket } from '../testing/memory-r2-bucket'

vi.mock('@shared/lib/error-reporting', () => ({ captureException: vi.fn() }))
// The app must not boot to list a sleeping agent: its session index is in the object's own SQLite.
const { boot, syncContainerStatus, actors } = vi.hoisted(() => ({ boot: vi.fn(), syncContainerStatus: vi.fn(async () => {}), actors: new WeakMap<object, unknown>() }))
vi.mock('../boot', () => ({
  boot,
  // One actor for each object, as the object holds it; a test drops it from `actors` to stand for a release.
  ownAgentActor: (slug: string, object: object) => {
    if (!actors.has(object)) {
      actors.set(object, {
        slug,
        live: async () => 'from the actor',
        listing: async () => 'from the actor',
        // The actor's own state, as the object reads its container's status through it.
        state: { runtime: () => ({ syncAgentStatus: syncContainerStatus }) },
        checkIdle: vi.fn(async () => {}),
      })
    }
    return actors.get(object)
  },
  autoSleepTimeoutMs: async () => 30 * 60_000,
}))

// Workers' FixedLengthStream, which Node lacks: it fails a stream that is not as long as it was said to be.
beforeAll(() => {
  vi.stubGlobal('FixedLengthStream', class extends TransformStream<Uint8Array, Uint8Array> {
    constructor(length: number) {
      let passed = 0
      super({
        transform: (chunk, controller) => {
          passed += chunk.byteLength
          controller.enqueue(chunk)
        },
        flush: () => {
          if (passed !== length) throw new TypeError(`FixedLengthStream did not see all expected bytes: ${passed} of ${length}`)
        },
      })
    }
  })
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

const OBJECT = 'a'.repeat(64)
const FILES = `agents/${OBJECT}/files/`
const STAGED = `agents/${OBJECT}/staged/`

/** R2 in memory holding one agent's saved workspace, with what a test looks at and puts there. */
function r2Bucket(pageSize?: number) {
  const bucket = memoryR2Bucket(pageSize)
  const under = (prefix: string) => bucket.keys().filter((key) => key.startsWith(prefix)).map((key) => key.slice(prefix.length))
  return {
    bucket,
    objects: bucket.objects,
    /** The keys of the saved entries, and of what is staged beside them. */
    saved: () => under(FILES),
    staged: () => under(STAGED),
    text: (key: string, prefix = FILES) => (bucket.objects.has(prefix + key) ? new TextDecoder().decode(bucket.objects.get(prefix + key)!.bytes) : undefined),
    metadata: (key: string, prefix = FILES) => bucket.objects.get(prefix + key)?.customMetadata,
    /** Puts an object there as a save would have; `size` stands for more bytes than a test can hold. */
    seed: (key: string, text: string, customMetadata?: Record<string, string>, options: { prefix?: string; size?: number; version?: string } = {}) =>
      void bucket.objects.set((options.prefix ?? FILES) + key, { bytes: new TextEncoder().encode(text), customMetadata, size: options.size, version: options.version }),
    version: (key: string) => bucket.objects.get(FILES + key)?.version,
  }
}

const request = (path: string, init?: RequestInit) => new Request(`http://workspace.internal${path}`, init)
const upload = (path: string, bytes: string, headers: Record<string, string> = {}) =>
  request(path, { method: 'PUT', headers: { 'x-content-length': String(bytes.length), 'x-mode': '644', ...headers }, body: bytes })

/** The pending jobs of an agent's object, in their order. */
const jobsOf = (object: AgentDurableObject) =>
  (object as unknown as { jobs(): { exec(query: string): { toArray(): unknown[] } } }).jobs().exec('SELECT key, version, staged FROM workspace_jobs ORDER BY id').toArray()

/**
 * The container an agent's object restores to: it answers POST /list as the real one does, with
 * every saved object, a page of the store at a time, and any other request with `rest`.
 */
const listingContainer = (object: AgentDurableObject, rest: (req: Request) => Promise<Response>) => async (req: Request) => {
  if (new URL(req.url).pathname !== '/list') return rest(req)
  const { workspace } = object as unknown as { workspace: SavedWorkspace }
  const objects: ListedObject[] = []
  let cursor: string | undefined
  do {
    const page = await workspace.page(null, cursor)
    objects.push(...page.objects)
    cursor = page.cursor
  } while (cursor)
  return Response.json(objects)
}

describe('serveWorkspaceRequest', () => {
  // The container's requests reach the agent's object for removals and held changes, while it runs.
  const serving = () => {
    const { object, ctx, r2 } = runningAgent(false)
    Object.assign(ctx, { container: { running: true } })
    const env = { WORKSPACES: r2.bucket, AGENT: { idFromString: (id: string) => id, get: () => object } }
    return { r2, object, serve: (req: Request) => serveWorkspaceRequest(req, env as unknown as Env, OBJECT) }
  }

  it("serves a file's bytes from R2 at its path, whole or only the bytes a range asks for", async () => {
    const { r2, serve } = serving()
    r2.seed('research/lead notes.md', '# Lead research')

    const whole = await serve(request('/files/research/lead%20notes.md'))
    const part = await serve(request('/files/research/lead%20notes.md', { headers: { range: 'bytes=2-5' } }))

    expect([whole.status, await whole.text()]).toEqual([200, '# Lead research'])
    expect([part.status, await part.text()]).toEqual([206, 'Lead'])
    expect((await serve(request('/files/research/other.md'))).status).toBe(404)
  })

  it('lists the saved files a page at a time: every entry, or what is right under one folder', async () => {
    const { r2 } = runningAgent(false, 2)
    const env = { WORKSPACES: r2.bucket }
    for (const key of ['AGENTS.md', 'notes/', 'notes/archive/2025.md', 'notes/mon.md', 'notes/tue.md']) r2.seed(key, 'x', { mode: '644' })
    type Page = { objects: Array<{ key: string; size: number; customMetadata?: Record<string, string> }>; folders: string[]; cursor?: string }
    const list = async (query: string) => {
      const response = await serveWorkspaceRequest(request(`/list${query}`), env as unknown as Env, OBJECT)
      return response.status === 200 ? ((await response.json()) as Page) : response.status
    }

    const first = (await list('')) as Page
    expect(first.objects).toEqual([{ key: 'AGENTS.md', size: 1, version: 'seeded', customMetadata: { mode: '644' } }, { key: 'notes/', size: 1, version: 'seeded', customMetadata: { mode: '644' } }])
    expect(first.cursor).toEqual(expect.any(String))
    expect(await list('?folder=')).toEqual({ objects: [expect.objectContaining({ key: 'AGENTS.md' })], folders: ['notes/'] })
    const notes = (await list('?folder=notes/')) as Page
    expect([notes.objects.map((object) => object.key), notes.folders]).toEqual([['notes/'], ['notes/archive/']])
    const rest = (await list(`?folder=notes/&cursor=${encodeURIComponent(notes.cursor!)}`)) as Page
    expect([rest.objects.map((object) => object.key), rest.folders, rest.cursor]).toEqual([['notes/mon.md', 'notes/tue.md'], [], undefined])
    expect([await list('?folder=notes'), await list('?folder=../')]).toEqual([400, 400])
  })

  it('stores an uploaded file at its path, with its mode and time', async () => {
    const { r2, serve } = serving()

    const response = await serve(upload('/files/research/lead%20notes.md', 'Find the decision maker.', { 'x-mode': '600', 'x-mtime': '1792670400000' }))

    expect(response.status).toBe(204)
    expect(response.headers.get('x-version')).toBe(r2.version('research/lead notes.md'))
    expect(r2.saved()).toEqual(['research/lead notes.md'])
    expect(r2.text('research/lead notes.md')).toBe('Find the decision maker.')
    expect(r2.metadata('research/lead notes.md')).toEqual({ mode: '600', mtime: '1792670400000' })
  })

  it('reports a save over a version the container did not restore or save, and still stores it', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.mocked(captureException).mockClear()
    const { r2, serve } = serving()
    r2.seed('notes.md', '# Notes, edited while asleep', undefined, { version: 'v-asleep' })

    const response = await serve(upload('/files/notes.md', '# Notes', { 'x-mode': '644', 'x-expected-version': 'v-restored' }))

    expect(response.status).toBe(204)
    expect(r2.text('notes.md')).toBe('# Notes')
    expect(captureException).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({
      tags: { component: 'agent-object', operation: 'stale-save' },
      extra: expect.objectContaining({ key: 'notes.md', expected: 'v-restored', found: 'v-asleep' }),
    }))
  })

  it('reports nothing for a save over the version the container had, or for a new file', async () => {
    vi.mocked(captureException).mockClear()
    const { r2, serve } = serving()
    r2.seed('notes.md', '# Notes', undefined, { version: 'v-had' })

    await serve(upload('/files/notes.md', '# Notes, day 2', { 'x-mode': '644', 'x-expected-version': 'v-had' }))
    await serve(upload('/files/ideas.md', '# Ideas', { 'x-mode': '644' }))

    expect(captureException).not.toHaveBeenCalled()
  })

  it('refuses an upload that is not as long as it says, and keeps the stored copy', async () => {
    const { r2, serve } = serving()
    r2.seed('notes.md', 'the earlier bytes')

    const response = await serve(upload('/files/notes.md', 'changed while it was read', { 'x-content-length': '5' }))

    expect(response.status).toBe(409)
    expect(r2.text('notes.md')).toBe('the earlier bytes')
  })

  it('stores a link with its target and a folder with its mode, each without bytes', async () => {
    const { r2, serve } = serving()

    const link = await serve(request('/files/latest.md', { method: 'PUT', headers: { 'x-link': encodeURIComponent('reports/q3 final.md') } }))
    const folder = await serve(request('/files/drafts/', { method: 'PUT', headers: { 'x-mode': '700' } }))

    expect([link.status, folder.status]).toEqual([204, 204])
    expect(r2.saved()).toEqual(['drafts/', 'latest.md'])
    expect(r2.metadata('latest.md')).toEqual({ link: 'reports/q3 final.md' })
    expect(r2.metadata('drafts/')).toEqual({ mode: '700' })
    expect(r2.text('latest.md')).toBe('')
  })

  it('removes the entries the container names, and nothing else, and leaves no pending job', async () => {
    const { r2, object, serve } = serving()
    for (const key of ['notes.md', 'drafts/', 'drafts/plan.md', 'reports/q3.md']) r2.seed(key, 'x')
    const entries = [{ key: 'notes.md', version: 'seeded' }, { key: 'drafts/' }, { key: 'drafts/plan.md', version: 'seeded' }]

    const response = await serve(request('/remove', { method: 'POST', body: JSON.stringify({ entries }) }))

    expect(response.status).toBe(204)
    expect(r2.saved()).toEqual(['reports/q3.md'])
    expect(jobsOf(object)).toEqual([])
  })

  it('keeps a newer source on immediate cleanup and replays a grouped removal before restore', async () => {
    const { r2, object, serve } = serving()
    r2.seed('note', 'newer note', {}, { version: 'new' })
    const remove = (entries: unknown[], afterExit = false) => serve(request('/remove', { method: 'POST', body: JSON.stringify({ entries, afterExit }) }))
    expect((await remove([{ key: 'note', version: 'old' }])).status).toBe(204)
    expect(r2.text('note')).toBe('newer note')

    r2.seed('a', 'first', {}, { version: 'one' })
    r2.seed('b', 'second', {}, { version: 'two' })
    r2.seed('a/note', 'second')
    r2.seed('b/note', 'first')
    expect((await remove([{ key: 'a', version: 'one' }, { key: 'b', version: 'two' }], true)).status).toBe(204)
    expect(jobsOf(object)).toHaveLength(2)
    expect(r2.text('a')).toBe('first')
    expect(r2.text('b')).toBe('second')
    Object.assign(object, { containerFetch: listingContainer(object, async () => new Response('restored')) })
    await (object as unknown as { restoreWorkspace(): Promise<void> }).restoreWorkspace()
    expect(r2.saved()).toEqual(['a/note', 'b/note', 'note'])
    expect(jobsOf(object)).toEqual([])
  })

  it('moves a saved file for the container, and refuses a new path too long for R2', async () => {
    const { r2, serve } = serving()
    r2.seed('draft.md', '# Q3 report', { mode: '600', mtime: '1792670400000' }, { version: 'v-draft' })
    const moves = [
      { from: 'draft.md', fromVersion: 'v-draft', to: 'reports/q3.md', toVersion: null, keepSource: false },
      { from: 'notes.md', fromVersion: 'v-notes', to: `${'deep/'.repeat(200)}notes.md`, toVersion: null, keepSource: false },
    ]

    const response = await serve(request('/move', { method: 'POST', body: JSON.stringify({ moves }) }))

    expect(await response.json()).toEqual({ moved: [{ version: r2.version('reports/q3.md') }, { refused: true }] })
    expect(r2.saved()).toEqual(['reports/q3.md'])
    expect(r2.metadata('reports/q3.md')).toEqual({ mode: '600', mtime: '1792670400000', 'move-source-version': 'v-draft' })
    expect((await serve(request('/move', { method: 'POST', body: JSON.stringify({ moves: [{ ...moves[0], to: '../out.md' }] }) }))).status).toBe(400)
  })

  it("stages a change at a cold file's path as a pending job, and leaves the file as it is", async () => {
    const { r2, object, serve } = serving()
    r2.seed('media/launch.mp4', 'the bytes of a launch video')

    const held = await serve(upload('/held/media/launch.mp4', 'the final cut'))
    expect([held.status, held.headers.get('x-version')]).toEqual([204, null])
    const [staged] = r2.staged()
    expect(r2.text(staged, STAGED)).toBe('the final cut')

    expect(jobsOf(object)).toEqual([{ key: 'media/launch.mp4', version: null, staged }])

    // A later removal at the path replaces the change held before it.
    expect((await serve(request('/held/media/launch.mp4', { method: 'PUT', headers: { 'x-removed': '1' } }))).status).toBe(204)
    expect(jobsOf(object)).toEqual([{ key: 'media/launch.mp4', version: null, staged: null }])
    expect(r2.staged()).toEqual([])
    expect(r2.text('media/launch.mp4')).toBe('the bytes of a launch video')
  })

  it('takes no path outside the workspace, and none too long for R2', async () => {
    const { r2, serve } = serving()

    expect((await serve(upload('/files/..%2F..%2Fother-agent%2Fnotes.md', 'x'))).status).toBe(404)
    expect((await serve(request('/remove', { method: 'POST', body: JSON.stringify({ entries: [{ key: '../notes.md' }] }) }))).status).toBe(400)
    expect((await serve(request('/remove', { method: 'POST', body: 'not json' }))).status).toBe(400)
    expect((await serve(upload(`/files/${'deep/'.repeat(200)}notes.md`, 'x'))).status).toBe(400)
    expect(r2.objects.size).toBe(0)
  })

  it('asks R2 to remove nothing at a path too long for it, and removes the rest', async () => {
    const { r2, serve } = serving()
    r2.seed('notes.md', 'x')
    const deleted = vi.spyOn(r2.bucket, 'delete')

    const response = await serve(request('/remove', { method: 'POST', body: JSON.stringify({ entries: [{ key: `${'deep/'.repeat(200)}notes.md` }, { key: 'notes.md' }] }) }))

    expect(response.status).toBe(204)
    expect(deleted.mock.calls).toEqual([[[`${FILES}notes.md`]]])
    expect(r2.saved()).toEqual([])
  })
})

/** The real stop code, on an object whose container calls are recorded instead of made. */
function agent(saved: boolean) {
  const calls: string[] = []
  const object = Object.create(AgentDurableObject.prototype) as AgentDurableObject & Record<string, unknown>
  Object.assign(object, {
    ctx: { id: { name: 'sales agent' } },
    saveWorkspace: async () => {
      calls.push('save')
      return saved
    },
    stop: async () => {
      calls.push('stop')
    },
    containerUp: async () => false,
    cancelIdleCheck: async () => {
      calls.push('cancelIdleCheck')
    },
  })
  /** The object's private members, which a test sets or replaces. */
  const internals = object as unknown as Record<string, unknown>
  return { object, calls, internals }
}

describe('AgentDurableObject stop', () => {
  it('stops the container after the workspace is saved, then drops its idle check', async () => {
    const { object, calls } = agent(true)

    await object.stopAgent()

    expect(calls).toEqual(['save', 'stop', 'cancelIdleCheck'])
  })

  it('keeps the container running when the save fails, and says so', async () => {
    const { object, calls } = agent(false)

    await expect(object.stopAgent()).rejects.toThrow('Saving the workspace of agent sales agent failed')
    expect(calls).toEqual(['save'])
  })

  it('waits for the container it watches to exit before the stop is over', async () => {
    const { object, calls, internals } = agent(true)
    let exit: () => void = () => {}
    internals.watching = new Promise<void>((resolve) => {
      exit = resolve
    })

    const stopped = object.stopAgent().then(() => calls.push('stopped'))
    await vi.waitFor(() => expect(calls).toEqual(['save', 'stop']))
    exit()
    await stopped

    expect(calls).toEqual(['save', 'stop', 'cancelIdleCheck', 'stopped'])
  })

  it('waits past half a minute for a container that still saves and packs its workspace', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const { object, calls, internals } = agent(true)
      let exit: () => void = () => {}
      internals.watching = new Promise<void>((resolve) => {
        exit = resolve
      })

      const stopped = object.stopAgent().then(() => calls.push('stopped'))
      await vi.advanceTimersByTimeAsync(60_000)
      expect(calls).toEqual(['save', 'stop'])
      exit()
      await stopped

      expect(calls).toEqual(['save', 'stop', 'cancelIdleCheck', 'stopped'])
    } finally {
      vi.useRealTimers()
    }
  })

  it('drops the container of an agent being deleted without saving its workspace', async () => {
    const { object, calls, internals } = agent(true)
    internals.containerUp = async () => true
    internals.destroy = async () => {
      calls.push('destroy')
    }

    await object.stopAgent({ discard: true })

    expect(calls).toEqual(['destroy', 'cancelIdleCheck'])
  })

  it('stops an agent whose container never started without signalling it', async () => {
    const { object } = agent(true)
    const signal = vi.fn(() => {
      throw new Error('signal() cannot be called on a container that is not running')
    })
    // The real `stop`, on a container that is not running.
    const real = object as unknown as { stop?: unknown; ctx: Record<string, unknown> }
    delete real.stop
    real.ctx.container = { running: false, signal }

    await object.stopAgent()

    expect(signal).not.toHaveBeenCalled()
  })
})

describe('AgentDurableObject while its agent starts', () => {
  /** A container whose agent process exists, so /state answers launched, as it does before the agent's API listens. */
  function launching(starting?: Promise<void>) {
    const object = Object.create(AgentDurableObject.prototype) as AgentDurableObject & Record<string, unknown>
    Object.assign(object, {
      ctx: { id: { name: 'sales agent' }, container: { running: true } },
      containerFetch: async () => Response.json({ launched: true }),
      starting,
    })
    return object
  }

  it('reads as not running until the start has finished, so reads stay on the saved workspace', async () => {
    expect(await launching(new Promise<void>(() => {})).agentRunning()).toBe(false)
  })

  it('reads as running once the start has finished', async () => {
    expect(await launching().agentRunning()).toBe(true)
  })

  it('leaves a container that gives no answer alone, and removes one that answers it has no agent', async () => {
    const destroy = vi.fn(async () => {})
    const silent = launching()
    Object.assign(silent, { destroy, containerFetch: async () => { throw new Error('Network connection lost.') } })
    expect(await silent.agentRunning()).toBe(false)
    expect(destroy).not.toHaveBeenCalled()

    const empty = launching()
    Object.assign(empty, { destroy, containerFetch: async () => Response.json({ launched: false }) })
    expect(await empty.agentRunning()).toBe(false)
    expect(destroy).toHaveBeenCalledTimes(1)
  })

  it('does not start a new container over one that gives no answer', async () => {
    const destroy = vi.fn(async () => {})
    const startContainer = vi.fn(async () => {})
    const silent = launching()
    Object.assign(silent, { destroy, startContainer, containerFetch: async () => { throw new Error('Network connection lost.') } })

    await expect(silent.startAgent({})).rejects.toThrow('is up but does not answer')

    expect(destroy).not.toHaveBeenCalled()
    expect(startContainer).not.toHaveBeenCalled()
  })

  it('asks a container that failed to answer once again before its silence counts', async () => {
    const object = launching()
    let asked = 0
    Object.assign(object, { containerFetch: async () => (++asked === 1 ? Promise.reject(new Error('Network connection lost.')) : Response.json({ launched: true })) })
    expect(await object.agentRunning()).toBe(true)
  })

  it('is not proven stopped while it starts or its container is up', async () => {
    expect(await launching(new Promise<void>(() => {})).containerStopped()).toBe(false)
    expect(await launching().containerStopped()).toBe(false)
  })
})

describe('AgentDurableObject with no container', () => {
  it('is proven stopped, so a session of a stopped agent can be deleted', async () => {
    const object = Object.create(AgentDurableObject.prototype) as AgentDurableObject & Record<string, unknown>
    Object.assign(object, { ctx: { id: { name: 'sales agent' }, container: { running: false } } })
    expect(await object.containerStopped()).toBe(true)
  })
})

/** The object's SQLite in memory, where its session index is kept. */
function storage() {
  const db = new Database(':memory:')
  const sql = {
    exec: (query: string, ...bindings: unknown[]) => {
      const statement = db.prepare(query)
      // The object's SQLite takes and gives bytes as an ArrayBuffer; this one as a Buffer.
      const bound = bindings.map((value) => (value instanceof ArrayBuffer ? Buffer.from(value) : value))
      let rowsWritten = 0
      const rows = (statement.reader ? statement.all(...bound) : ((rowsWritten = statement.run(...bound).changes), [])) as Array<Record<string, unknown>>
      for (const row of rows) for (const [key, value] of Object.entries(row)) if (Buffer.isBuffer(value)) row[key] = new Uint8Array(value).buffer
      return { toArray: () => rows, rowsWritten }
    },
  }
  // The object's key-value storage, synchronous as the SQLite-backed one is.
  const values = new Map<string, unknown>()
  const kv = { get: (key: string) => values.get(key), put: (key: string, value: unknown) => void values.set(key, value), delete: (key: string) => values.delete(key) }
  return { sql, kv, transactionSync: <T>(run: () => T) => db.transaction(run)() }
}

/** An agent's object with the real saved workspace over R2 in memory; `running`: its agent is up. */
function runningAgent(running = true, pageSize?: number) {
  const r2 = r2Bucket(pageSize)
  const object = Object.create(AgentDurableObject.prototype) as AgentDurableObject & Record<string, unknown>
  const ctx = { id: { name: 'sales agent', toString: () => OBJECT }, storage: storage() }
  Object.assign(object, {
    ctx,
    env: { WORKSPACES: r2.bucket },
    workspace: new SavedWorkspace(r2.bucket, OBJECT),
    storeLock: Promise.resolve(),
    agentUp: async () => running,
  })
  return { object, ctx, r2 }
}

describe("AgentDurableObject saving its container's workspace", () => {
  const saving = (running: boolean, answer: () => Response) => {
    const agent = runningAgent(running)
    const sent: string[] = []
    Object.assign(agent.object, {
      containerFetch: async (req: Request, port: number) => {
        sent.push(`${port} ${req.method} ${new URL(req.url).pathname}`)
        return answer()
      },
    })
    return { ...agent, sent }
  }

  it('has the container save its whole workspace', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const { object, sent } = saving(true, () => new Response('3 stored, 1 removed'))

    expect(await object.saveWorkspace()).toBe(true)
    expect(sent).toEqual(['8090 POST /save'])
  })

  it('fails the save, and reports it, when the container could not save', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const { object } = saving(true, () => new Response('the store is away', { status: 500 }))

    expect(await object.saveWorkspace()).toBe(false)
    expect(captureException).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({ tags: { component: 'agent-object', operation: 'save-workspace' } }))
  })

  it('asks nothing of a container no agent runs on: its workspace must not replace the saved one', async () => {
    const { object, sent } = saving(false, () => new Response('saved'))

    expect(await object.saveWorkspace()).toBe(true)
    expect(sent).toEqual([])
  })
})

describe('AgentDurableObject with pending jobs on its saved files', () => {
  const internalsOf = (object: AgentDurableObject) =>
    object as unknown as { onContainerExit(outcome: string): void; storeLock: Promise<unknown>; restoreWorkspace(): Promise<void> }

  /** A stopped container removed a cold video it had moved, and wrote new bytes at another cold path. */
  async function pending() {
    const agent = runningAgent(false)
    agent.r2.seed('media/launch.mp4', 'the bytes of a launch video', { mode: '644' })
    agent.r2.seed('media/first-cut.mp4', 'the bytes of a launch video', { mode: '644' })
    agent.r2.seed('data/leads.csv', 'name\nDana\n', { mode: '644' })
    agent.r2.seed('the-leads', 'name\nDana\nLee\n', { mode: '600', mtime: '1792670400000' }, { prefix: STAGED })
    const container = { running: true }
    Object.assign(agent.ctx, { container })
    await agent.object.holdChange({ key: 'media/launch.mp4', version: null, staged: null })
    await agent.object.holdChange({ key: 'data/leads.csv', version: null, staged: 'the-leads' })
    container.running = false
    return agent
  }

  const restoring = (object: AgentDurableObject) => {
    let restored: Array<{ path: string; size: number; mode: number; mtimeMs?: number }> = []
    Object.assign(object, {
      containerFetch: listingContainer(object, async (req: Request) => {
        restored = ((await req.json()) as { files: typeof restored }).files
        return new Response('restored')
      }),
    })
    return () => restored
  }

  it('runs them before a start lists the files for the container', async () => {
    const agent = await pending()
    const restored = restoring(agent.object)

    await internalsOf(agent.object).restoreWorkspace()

    expect(restored().map((entry) => entry.path)).toEqual(['data/leads.csv', 'media/first-cut.mp4'])
    expect(restored()[0]).toMatchObject({ size: 14, mode: 0o600, mtimeMs: 1792670400000 })
    expect(agent.r2.text('data/leads.csv')).toBe('name\nDana\nLee\n')
    expect(agent.r2.staged()).toEqual([])
    expect(jobsOf(agent.object)).toEqual([])
  })

  it('runs them when the container exits, and leaves them while one is up', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const agent = await pending()
    const internals = internalsOf(agent.object)
    const container = { running: true }
    Object.assign(agent.ctx, { container })

    internals.onContainerExit('code 0')
    await internals.storeLock
    expect(jobsOf(agent.object)).toHaveLength(2)
    expect(agent.r2.saved()).toContain('media/launch.mp4')

    container.running = false
    internals.onContainerExit('code 0')
    await internals.storeLock
    expect(jobsOf(agent.object)).toEqual([])
    expect(agent.r2.saved()).toEqual(['data/leads.csv', 'media/first-cut.mp4'])
  })

  it('runs them before a write made while the agent sleeps when running them at the exit failed, so the next start does not undo the write', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const failed = vi.spyOn(console, 'error').mockImplementation(() => {})
    const agent = await pending()
    const internals = internalsOf(agent.object)
    vi.spyOn(agent.r2.bucket, 'delete').mockRejectedValueOnce(new Error('R2 is away'))
    internals.onContainerExit('code 0')
    await internals.storeLock
    expect(failed).toHaveBeenCalledWith(expect.stringContaining('running the pending jobs failed'), expect.any(Error))
    expect(jobsOf(agent.object)).toHaveLength(2)

    expect(await agent.object.storedWrite('media/launch.mp4', new TextEncoder().encode('the new launch video'))).toBe(true)
    expect(jobsOf(agent.object)).toEqual([])

    restoring(agent.object)
    await internals.restoreWorkspace()
    expect(agent.r2.text('media/launch.mp4')).toBe('the new launch video')
    expect(agent.r2.saved()).toEqual(['data/leads.csv', 'media/first-cut.mp4', 'media/launch.mp4'])
  })

  // The object was not in memory when the container exited, so it ran nothing then.
  it('runs them before a write made while the agent sleeps when this object did not see the exit', async () => {
    const agent = await pending()

    expect(await agent.object.storedWrite('data/leads.csv', new TextEncoder().encode('name\nMorgan\n'))).toBe(true)

    expect(jobsOf(agent.object)).toEqual([])
    expect(agent.r2.text('data/leads.csv')).toBe('name\nMorgan\n')
    expect(agent.r2.saved()).toEqual(['data/leads.csv', 'media/first-cut.mp4'])
  })

  it('refuses a write while the container is up but does not answer, and runs no job', async () => {
    const agent = await pending()
    Object.assign(agent.ctx, { container: { running: true } })

    await expect(agent.object.storedWrite('media/launch.mp4', new TextEncoder().encode('the new launch video'))).rejects.toThrow('does not answer')

    expect(jobsOf(agent.object)).toHaveLength(2)
    expect(agent.r2.text('media/launch.mp4')).toBe('the bytes of a launch video')
  })

  it('restores the file where a container that ended early left a file and a folder at one path', async () => {
    const agent = runningAgent(false)
    // The folder drafts became one file, whose folder was not removed yet. The file reports was
    // becoming a folder: its marker and one entry are stored, the file is not removed yet.
    agent.r2.seed('drafts/', '', { mode: '755' })
    agent.r2.seed('drafts/plan.md', 'the old plan', { mode: '644' })
    agent.r2.seed('drafts', 'one file now', { mode: '644' })
    agent.r2.seed('reports', 'the report', { mode: '644' })
    agent.r2.seed('reports/', '', { mode: '755' })
    agent.r2.seed('reports/q3.md', '# Q3', { mode: '644' })
    const restored = restoring(agent.object)

    await internalsOf(agent.object).restoreWorkspace()

    expect(restored().map((entry) => entry.path)).toEqual(['drafts', 'reports'])
    expect(agent.r2.saved()).toEqual(['drafts', 'reports'])
    expect(agent.r2.text('reports')).toBe('the report')
  })

  it('waits for them on the first sleeping listing, and leaves them while the container is up', async () => {
    const agent = await pending()
    const container = { running: true }
    Object.assign(agent.ctx, { container })

    expect(await agent.object.storedEntry('media')).toHaveLength(2)
    expect(jobsOf(agent.object)).toHaveLength(2)

    container.running = false
    expect(await agent.object.storedEntry('media')).toEqual([expect.objectContaining({ path: 'media/first-cut.mp4' })])
    expect(jobsOf(agent.object)).toEqual([])
  })

  it('answers a sleeping read elsewhere while the jobs run, and waits for them on a read where one is', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const agent = await pending()
    agent.r2.seed('notes.md', 'call Dana on Friday', { mode: '644' })
    let reachR2!: () => void
    const r2Slow = new Promise<void>((resolve) => { reachR2 = resolve })
    const remove = agent.r2.bucket.delete.bind(agent.r2.bucket)
    vi.spyOn(agent.r2.bucket, 'delete').mockImplementationOnce(async (keys) => {
      await r2Slow
      return remove(keys)
    })
    internalsOf(agent.object).onContainerExit('code 0')

    expect(await agent.object.storedEntry('notes.md')).toMatchObject({ path: 'notes.md' })
    let mediaListed = false
    const media = agent.object.storedEntry('media').then((entry) => {
      mediaListed = true
      return entry
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(mediaListed).toBe(false)
    expect(jobsOf(agent.object)).toHaveLength(2)

    reachR2()
    expect(await media).toEqual([expect.objectContaining({ path: 'media/first-cut.mp4' })])
    expect(jobsOf(agent.object)).toEqual([])
  })

  it('removes what a stopped container removed in a few R2 deletes, not one per file', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const agent = runningAgent(false)
    const container = { running: true }
    Object.assign(agent.ctx, { container })
    const removed = Array.from({ length: 1500 }, (_, i) => ({ key: `runs/run-${i}.json`, version: `v-run-${i}` }))
    for (const { key, version } of removed) agent.r2.seed(key, '{"score": 1}', { mode: '644' }, { version })
    agent.r2.seed('notes.md', 'call Dana on Friday', { mode: '644' })
    await agent.object.removeSaved(removed, true)
    const deletes = vi.spyOn(agent.r2.bucket, 'delete')

    container.running = false
    internalsOf(agent.object).onContainerExit('code 0')
    await internalsOf(agent.object).storeLock

    expect(agent.r2.saved()).toEqual(['notes.md'])
    expect(deletes.mock.calls.map(([keys]) => [keys].flat().length)).toEqual([1000, 500])
    expect(jobsOf(agent.object)).toEqual([])
  })

  it('returns the staged bytes and metadata on the first sleeping read', async () => {
    const agent = await pending()
    const [part, stat] = await Promise.all([
      agent.object.storedRead('data/leads.csv', { start: 10 }),
      agent.object.storedEntry('data/leads.csv'),
    ])
    expect(part?.size).toBe(14)
    expect(await new Response(part?.stream).text()).toBe('Lee\n')
    expect(stat).toMatchObject({ size: 14, mode: 0o600 })
    expect(jobsOf(agent.object)).toEqual([])
  })

  it('retries a failed replay on the next read', async () => {
    const agent = await pending()
    vi.spyOn(agent.r2.bucket, 'delete').mockRejectedValueOnce(new Error('R2 is away'))
    await expect(agent.object.storedRead('data/leads.csv')).rejects.toThrow('R2 is away')
    expect(jobsOf(agent.object)).toHaveLength(2)
    const read = await agent.object.storedRead('data/leads.csv')
    expect(await new Response(read?.stream).text()).toBe('name\nDana\nLee\n')
  })

  it('completes a removal that ended part way only for the version it named, so a newer copy stored since stays', async () => {
    const agent = runningAgent(false)
    Object.assign(agent.ctx, { container: { running: true } })
    agent.r2.seed('drafts/plan.md', 'the old plan', { mode: '644' }, { version: 'v-old' })
    agent.r2.seed('notes.md', 'old notes', { mode: '644' }, { version: 'v-notes' })
    vi.spyOn(agent.r2.bucket, 'delete').mockRejectedValueOnce(new Error('R2 is away'))

    await expect(agent.object.removeSaved([{ key: 'drafts/plan.md', version: 'v-old' }, { key: 'notes.md', version: 'v-notes' }, { key: 'drafts/', version: null }])).rejects.toThrow('R2 is away')
    // The container saved a new plan at the same path before the removal was completed.
    agent.r2.seed('drafts/plan.md', 'the new plan', { mode: '644' }, { version: 'v-new' })
    expect(jobsOf(agent.object)).toEqual([{ key: 'drafts/plan.md', version: 'v-old', staged: null }, { key: 'notes.md', version: 'v-notes', staged: null }])

    restoring(agent.object)
    await internalsOf(agent.object).restoreWorkspace()

    expect(agent.r2.saved()).toEqual(['drafts/plan.md'])
    expect(agent.r2.text('drafts/plan.md')).toBe('the new plan')
    expect(jobsOf(agent.object)).toEqual([])
  })

  it('moves a saved file as one pending job: copied, the old path removed, the job cleared', async () => {
    const agent = runningAgent(false)
    Object.assign(agent.ctx, { container: { running: true } })
    agent.r2.seed('draft.md', '# Q3 report', { mode: '644' }, { version: 'v-draft' })

    const [version] = await agent.object.moveSaved([{ from: 'draft.md', fromVersion: 'v-draft', to: 'q3.md', toVersion: null, keepSource: false }])

    expect(version).toBe(agent.r2.version('q3.md'))
    expect(agent.r2.saved()).toEqual(['q3.md'])
    expect(agent.r2.text('q3.md')).toBe('# Q3 report')
    expect(jobsOf(agent.object)).toEqual([])
  })

  it('keeps the old object of a cold file it moves until the container has exited', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const agent = runningAgent(false)
    const container = { running: true }
    Object.assign(agent.ctx, { container })
    agent.r2.seed('media/launch.mp4', 'the bytes of a launch video', { mode: '644' }, { version: 'v-cold' })

    await agent.object.moveSaved([{ from: 'media/launch.mp4', fromVersion: 'v-cold', to: 'media/first-cut.mp4', toVersion: null, keepSource: true }])
    expect(agent.r2.saved()).toEqual(['media/first-cut.mp4', 'media/launch.mp4'])
    expect(jobsOf(agent.object)).toEqual([{ key: 'media/launch.mp4', version: 'v-cold', staged: null }])

    container.running = false
    internalsOf(agent.object).onContainerExit('code 0')
    await internalsOf(agent.object).storeLock
    expect(agent.r2.saved()).toEqual(['media/first-cut.mp4'])
    expect(jobsOf(agent.object)).toEqual([])
  })

  it.each([false, true])('keeps the source on a conflicting destination (cold source: %s)', async (keepSource) => {
    const agent = runningAgent(false)
    Object.assign(agent.ctx, { container: { running: true } })
    agent.r2.seed('draft', 'important', {}, { version: 'v-draft' })
    agent.r2.seed('dest', 'temporary', {}, { version: 'unseen' })
    const result = await agent.object.moveSaved([{ from: 'draft', fromVersion: 'v-draft', to: 'dest', toVersion: null, keepSource }])
    expect(result).toEqual([null])
    expect(jobsOf(agent.object)).toEqual([])
    expect(agent.r2.text('draft')).toBe('important')
    expect(agent.r2.text('dest')).toBe('temporary')
  })

  it.each([false, true])('replays a move whose copy reply was lost (destination overwritten: %s)', async (overwritten) => {
    const agent = runningAgent(false)
    const container = { running: true }
    Object.assign(agent.ctx, { container })
    agent.r2.seed('draft', 'important', { mode: '600' }, { version: 'v-draft' })
    const workspace = new SavedWorkspace(agent.r2.bucket, OBJECT)
    Object.assign(agent.object, { workspace })
    const copy = workspace.copy.bind(workspace)
    vi.spyOn(workspace, 'copy').mockImplementationOnce(async (move) => {
      await copy(move)
      throw new Error('lost copy reply')
    })
    const move = { from: 'draft', fromVersion: 'v-draft', to: 'dest', toVersion: null, keepSource: false }
    await expect(agent.object.moveSaved([move])).rejects.toThrow('lost copy reply')
    const copiedVersion = agent.r2.version('dest')
    expect(agent.r2.text('draft')).toBe('important')
    expect(jobsOf(agent.object)).toHaveLength(1)
    if (overwritten) agent.r2.seed('dest', 'different bytes', {}, { version: 'later' })

    container.running = false
    await agent.object.storedEntry('')
    expect(agent.r2.text('draft')).toBe(overwritten ? 'important' : undefined)
    expect(agent.r2.text('dest')).toBe(overwritten ? 'different bytes' : 'important')
    expect(agent.r2.version('dest')).toBe(overwritten ? 'later' : copiedVersion)
    expect(jobsOf(agent.object)).toEqual([])
  })

  it('completes a move cut short, and copies nothing over a newer object at the new path', async () => {
    const agent = runningAgent(false)
    Object.assign(agent.ctx, { container: { running: true } })
    agent.r2.seed('draft.md', '# Q3 report', { mode: '644' }, { version: 'v-draft' })
    agent.r2.seed('plan.md', 'the plan', { mode: '644' }, { version: 'v-plan' })
    // R2 fails the removal of the old path: each move is copied, and its job is left.
    vi.spyOn(agent.r2.bucket, 'delete').mockRejectedValue(new Error('R2 is away'))
    await expect(agent.object.moveSaved([
      { from: 'draft.md', fromVersion: 'v-draft', to: 'q3.md', toVersion: null, keepSource: false },
      { from: 'plan.md', fromVersion: 'v-plan', to: 'week.md', toVersion: null, keepSource: false },
    ])).rejects.toThrow('R2 is away')
    vi.mocked(agent.r2.bucket.delete).mockRestore()
    // The container stored newer bytes at one new path since.
    agent.r2.seed('week.md', 'the newer week', { mode: '644' }, { version: 'v-week' })

    restoring(agent.object)
    await internalsOf(agent.object).restoreWorkspace()

    expect(agent.r2.saved()).toEqual(['q3.md', 'week.md'])
    expect(agent.r2.text('q3.md')).toBe('# Q3 report')
    expect(agent.r2.text('week.md')).toBe('the newer week')
    expect(jobsOf(agent.object)).toEqual([])
  })

  it('keeps one held change per path: a newer one replaces the job and the staged copy before it', async () => {
    const agent = runningAgent(false)
    Object.assign(agent.ctx, { container: { running: true } })
    agent.r2.seed('media/launch.mp4', 'the bytes of a launch video', { mode: '644' })
    agent.r2.seed('first-cut', 'the first cut', { mode: '644' }, { prefix: STAGED })
    agent.r2.seed('final-cut', 'the final cut', { mode: '644' }, { prefix: STAGED })

    await agent.object.holdChange({ key: 'media/launch.mp4', version: null, staged: 'first-cut' })
    await agent.object.holdChange({ key: 'media/launch.mp4', version: null, staged: 'final-cut' })

    expect(jobsOf(agent.object)).toEqual([{ key: 'media/launch.mp4', version: null, staged: 'final-cut' }])
    expect(agent.r2.staged()).toEqual(['final-cut'])
  })

  it('records no job for a container that is gone: a late request from it does not undo a write made since', async () => {
    const agent = runningAgent(false)
    agent.r2.seed('notes.md', 'old notes', { mode: '644' }, { version: 'v-notes' })
    agent.r2.seed('late-cut', 'the late cut', { mode: '644' }, { prefix: STAGED })

    await expect(agent.object.holdChange({ key: 'notes.md', version: null, staged: 'late-cut' })).rejects.toThrow('not running')
    await expect(agent.object.removeSaved([{ key: 'notes.md', version: 'v-notes' }])).rejects.toThrow('not running')
    await expect(agent.object.moveSaved([{ from: 'notes.md', fromVersion: 'v-notes', to: 'q3.md', toVersion: null, keepSource: false }])).rejects.toThrow('not running')

    expect(jobsOf(agent.object)).toEqual([])
    expect(agent.r2.text('notes.md')).toBe('old notes')
  })

  it('removes a folder while the agent sleeps as jobs, and completes one that failed part way before the next change', async () => {
    const agent = runningAgent(false, 2)
    const bytes = (value: string) => new TextEncoder().encode(value)
    for (const name of ['mon', 'tue', 'wed']) await agent.object.storedWrite(`notes/${name}.md`, bytes(name))
    // R2 removes the first file of the folder, then fails.
    const remove = agent.r2.bucket.delete.bind(agent.r2.bucket)
    vi.spyOn(agent.r2.bucket, 'delete').mockImplementationOnce(async (keys) => {
      await remove([keys].flat()[0])
      throw new Error('R2 is away')
    })

    await expect(agent.object.storedRemove('notes')).rejects.toThrow('R2 is away')
    expect(agent.r2.saved()).toEqual(['notes/tue.md', 'notes/wed.md'])
    expect(jobsOf(agent.object)).toHaveLength(3)

    // The next change runs the jobs first, and a file written there since is newer than any of them.
    expect(await agent.object.storedWrite('notes/mon.md', bytes('a new Monday'))).toBe(true)
    expect(jobsOf(agent.object)).toEqual([])
    expect(agent.r2.saved()).toEqual(['notes/mon.md'])
    expect(agent.r2.text('notes/mon.md')).toBe('a new Monday')
  })
})

describe('coldFiles', () => {
  const MiB = 1024 ** 2
  const sized = (path: string, size: number) => ({ path, size, mode: 0o644, kind: 'file' as const })
  const paths = (files: Array<{ path: string }>) => files.map((entry) => entry.path)

  it('leaves in R2 the files whose copy does not fit the time budget, at 100 MiB a second', () => {
    const files = [sized('media/launch.mp4', 230 * MiB), sized('notes.md', 1024), sized('reports/q3.pdf', 100 * MiB), { path: 'drafts', size: 0, mode: 0o755, kind: 'dir' as const }]

    // About 1 s for the report and next to nothing for the notes; the video's 2.3 s would pass the 2 s.
    expect(paths(coldFiles(files, 2_000))).toEqual(['media/launch.mp4'])
  })

  it('selects the same equal-size files at pack time and wake regardless of input order', () => {
    const first = sized('reports/a.csv', 60 * MiB)
    const second = sized('reports/b.csv', 60 * MiB)
    const atStop = coldFiles([second, first], 1_000)
    const atWake = coldFiles([first, second], 1_000)

    expect(paths(atStop)).toEqual(['reports/b.csv'])
    expect(paths(atWake)).toEqual(paths(atStop))
  })

  it('counts each file, so many small files fill the budget too: about 7,500 a second', () => {
    const files = Array.from({ length: 10_000 }, (_, i) => sized(`cache/f${i}`, 1))

    expect(coldFiles(files, 1_000).length).toBeGreaterThan(2_400)
    expect(coldFiles(files, 1_000).length).toBeLessThan(2_600)
  })

  it('copies the files the agent reads at its start before smaller files', () => {
    const files = [sized('.claude/skills/lead-research/SKILL.md', 133 * MiB), sized('artifacts/pipeline/index.js', 100 * MiB), sized('AGENTS.md', 1024), sized('data/leads.csv', 10 * MiB), sized('docs/AGENTS.md', 10 * MiB)]

    // The files the agent reads at its start take about 2.33 s of the 2.4 s, and no other file fits after them.
    expect(paths(coldFiles(files, 2_400))).toEqual(['data/leads.csv', 'docs/AGENTS.md'])
  })

  it('leaves in R2 a file the agent reads at its start when it does not fit the budget', () => {
    const files = [sized('.claude/skills/lead-research/assets/model.bin', 270 * MiB), sized('AGENTS.md', 1024), sized('notes.md', 1024)]

    expect(paths(coldFiles(files, 1_000))).toEqual(['.claude/skills/lead-research/assets/model.bin'])
  })
})

describe('restoreBudgetMs', () => {
  it('reads a deployment\'s budget, at most 3 s, and is 2 s when unset or not a number', () => {
    expect([undefined, '', 'fast', '-5'].map(restoreBudgetMs)).toEqual([2_000, 2_000, 2_000, 2_000])
    expect(['1500', ' 2500 ', '3000', '10000'].map(restoreBudgetMs)).toEqual([1_500, 2_500, 3_000, 3_000])
  })
})

describe('bridgeWebSocket', () => {
  type Listener = (event: { data?: unknown; code?: number; reason?: string }) => void
  function socket() {
    const listeners = new Map<string, Listener>()
    const sent: unknown[] = []
    return {
      sent,
      accept: () => {},
      close: () => {},
      send: (data: unknown) => sent.push(data),
      addEventListener: (type: string, listener: Listener) => listeners.set(type, listener),
      deliver: (data: unknown) => listeners.get('message')!({ data }),
    }
  }

  it('forwards a binary message that arrives as a Blob as its bytes, in the order the messages came', async () => {
    const container = socket()
    const server = socket()
    vi.stubGlobal('WebSocketPair', class {
      0 = socket()
      1 = server
    })
    // Node's Response refuses a 101 status and a webSocket: the bridge's answer is not looked at here.
    const NodeResponse = globalThis.Response
    vi.stubGlobal('Response', class {})

    bridgeWebSocket({ status: 101, headers: new Headers() } as Response, container as never)
    container.deliver(new Blob([new Uint8Array([0xff, 0xd8, 0xff])]))
    container.deliver('{"type":"frame-done"}')
    await vi.waitFor(() => expect(server.sent).toHaveLength(2))
    vi.stubGlobal('Response', NodeResponse)

    expect([...new Uint8Array(server.sent[0] as ArrayBuffer)]).toEqual([0xff, 0xd8, 0xff])
    expect(server.sent[1]).toBe('{"type":"frame-done"}')
  })
})

describe("AgentDurableObject starting its agent's container", () => {
  const SNAPSHOT = { id: 'snap-1', name: 'agent-0.6.11', size: 2254857830 }
  type Start = { image?: string; containerSnapshot?: unknown; entrypoint: string[]; env: Record<string, string>; instance: string }

  /** The real start code over a container that records each start; `ports` says whether the n-th start's port opens. */
  function starting(variable: string | undefined, ports: boolean[] = [true]) {
    const starts: Start[] = []
    const calls: string[] = []
    const container = {
      running: false,
      images: { agent: 'registry.example.com/agent@sha256:abc' },
      start: (options: Start) => {
        starts.push(options)
        container.running = true
      },
      setInactivityTimeout: async () => {},
      destroy: async () => {
        calls.push('destroy')
        container.running = false
      },
      exec: async () => ({ output: async () => ({ stdout: new TextEncoder().encode('CLOUDFLARE_LOCATION=sjc04\n').buffer }) }),
    }
    const object = Object.create(AgentDurableObject.prototype) as AgentDurableObject
    Object.assign(object, {
      ctx: { id: { name: 'sales agent' }, container },
      env: { CONTAINER_SNAPSHOT: variable },
      routeContainerCalls: async () => {
        calls.push('route')
      },
      watchContainer: () => {},
      waitForPort: async () => {
        if (!ports[starts.length - 1]) throw new Error("Port 8090 of agent sales agent's container did not open")
      },
    })
    const start = (instance = 'standard-3') =>
      (object as unknown as { startContainer(env: Record<string, string>, instance: string): Promise<void> }).startContainer({ AGENT_ID: 'sales agent' }, instance)
    return { start, starts, calls }
  }

  beforeAll(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'log').mockImplementation(() => {})
  })

  it('starts from the container snapshot the deployment names, inside the image it holds', async () => {
    const { start, starts } = starting(JSON.stringify(SNAPSHOT))

    await start()

    expect(starts).toHaveLength(1)
    expect(starts[0].containerSnapshot).toEqual(SNAPSHOT)
    expect(starts[0].image).toBeUndefined()
    expect(starts[0].entrypoint.join(' ')).toContain('exec chroot /img')
    // A snapshot start does not apply image env, so the cold-files server's thread pool is sized here.
    expect(starts[0].env).toEqual({ UV_THREADPOOL_SIZE: '128', AGENT_ID: 'sales agent' })
  })

  it('starts from the image when the deployment names no snapshot', async () => {
    const { start, starts } = starting(undefined)

    await start()

    expect(starts.map((options) => [options.image, options.containerSnapshot])).toEqual([['registry.example.com/agent@sha256:abc', undefined]])
    expect(starts[0].entrypoint).toEqual(['/opt/gamut/cloudflare/cf-workspace-start.sh'])
    expect(starts[0].env).toEqual({ UV_THREADPOOL_SIZE: '128', AGENT_ID: 'sales agent' })
  })

  it('starts from the image in the same call when the snapshot start fails, and reports where it failed', async () => {
    vi.mocked(captureException).mockClear()
    const { start, starts, calls } = starting(JSON.stringify(SNAPSHOT), [false, true])

    await start()

    expect(starts.map((options) => (options.containerSnapshot ? 'snapshot' : 'image'))).toEqual(['snapshot', 'image'])
    // The failed container is gone before the image starts, and the image's container gets its own routes.
    expect(calls).toEqual(['route', 'destroy', 'route'])
    expect(captureException).toHaveBeenCalledTimes(1)
    expect(vi.mocked(captureException).mock.calls[0][1]).toMatchObject({ extra: { agent: 'sales agent', snapshot: 'agent-0.6.11', location: 'sjc04' } })
  })

  it('starts from the image, and reports it, when the variable is not a snapshot handle', async () => {
    vi.mocked(captureException).mockClear()
    const { start, starts } = starting('{"id":"snap-1"}')

    await start()

    expect(starts.map((options) => (options.containerSnapshot ? 'snapshot' : 'image'))).toEqual(['image'])
    expect(captureException).toHaveBeenCalledTimes(1)
  })

  it('starts the snapshot and the image fallback on the instance type picked for the agent', async () => {
    const { start, starts } = starting(JSON.stringify(SNAPSHOT), [false, true])

    await start('standard-4')

    expect(starts.map((options) => options.instance)).toEqual(['standard-4', 'standard-4'])
  })

  it('fails the start when the image does not come up either', async () => {
    const { start, starts } = starting(JSON.stringify(SNAPSHOT), [false, false])

    await expect(start()).rejects.toThrow('did not open')
    expect(starts).toHaveLength(2)
  })
})

describe('AgentDurableObject writing a file while its agent sleeps', () => {
  const text = async (read: { stream: ReadableStream<Uint8Array> } | null) => (read ? new Response(read.stream).text() : null)
  const bytes = (value: string) => new TextEncoder().encode(value)

  it('writes a file to R2 at its path before it answers, and reads it back whole or in part', async () => {
    const agent = runningAgent(false)

    expect(await agent.object.storedWrite('AGENTS.md', bytes('first'))).toBe(true)

    expect(agent.r2.saved()).toEqual(['AGENTS.md'])
    expect(agent.r2.text('AGENTS.md')).toBe('first')
    expect(agent.r2.metadata('AGENTS.md')).toMatchObject({ mode: '644' })
    expect(await text(await agent.object.storedRead('AGENTS.md'))).toBe('first')
    expect(await text(await agent.object.storedRead('AGENTS.md', { start: 1, end: 2 }))).toBe('ir')
  })

  it('keeps the mode a file had when it is written again, unless the write names one', async () => {
    const agent = runningAgent(false)
    agent.r2.seed('deploy.sh', 'echo old', { mode: '750' })

    await agent.object.storedWrite('deploy.sh', bytes('echo new'))
    expect([agent.r2.text('deploy.sh'), agent.r2.metadata('deploy.sh')?.mode]).toEqual(['echo new', '750'])

    await agent.object.storedWrite('deploy.sh', bytes('echo new'), 0o600)
    expect(agent.r2.metadata('deploy.sh')?.mode).toBe('600')
  })

  it('does not write while the agent runs: the write belongs to its container', async () => {
    const agent = runningAgent(true)
    expect(await agent.object.storedWrite('AGENTS.md', bytes('first'))).toBe(false)
    expect(agent.r2.saved()).toEqual([])
  })

  it('keeps both of two appends made at the same time, and reads nothing past the end of a file', async () => {
    const agent = runningAgent(false)
    await agent.object.storedWrite('session.jsonl', bytes('{"turn":0}\n'))

    const added = await Promise.all([
      agent.object.appendToFile('session.jsonl', bytes('{"turn":1}\n')),
      agent.object.appendToFile('session.jsonl', bytes('{"turn":2}\n')),
    ])

    expect(added).toEqual(['done', 'done'])
    expect(await text(await agent.object.storedRead('session.jsonl'))).toBe('{"turn":0}\n{"turn":1}\n{"turn":2}\n')
    expect(await text(await agent.object.storedRead('session.jsonl', { start: 500 }))).toBe('')
    expect(await text(await agent.object.storedRead('session.jsonl', { start: 22, end: 900 }))).toBe('{"turn":2}\n')
    expect(await agent.object.appendToFile('voice/notes.txt', bytes('hello'))).toBe('done')
    expect(await text(await agent.object.storedRead('voice/notes.txt'))).toBe('hello')
    expect(await agent.object.appendToFile('voice', bytes('x'))).toBe('not-a-file')
  })

  it("adds to a running agent's file through the container's cf-workspace-server, which refuses a folder", async () => {
    const agent = runningAgent()
    const sent: string[] = []
    Object.assign(agent.object, {
      containerFetch: async (req: Request, port: number) => {
        const { pathname, searchParams } = new URL(req.url)
        sent.push(`${port} ${req.method} ${pathname} ${searchParams.get('path')}: ${await req.text()}`)
        return searchParams.get('path') === 'logs' ? new Response('not a file', { status: 409 }) : new Response('appended')
      },
    })

    expect(await agent.object.appendToFile('session.jsonl', bytes('{"turn":1}\n'))).toBe('done')
    expect(await agent.object.appendToFile('logs', bytes('x'))).toBe('not-a-file')

    expect(sent).toEqual(['8090 POST /append session.jsonl: {"turn":1}\n', '8090 POST /append logs: x'])
    expect(agent.r2.saved()).toEqual([])
  })

  it('keeps a folder made while the agent sleeps, and lists only what is in the folder asked for', async () => {
    const agent = runningAgent(false)
    await agent.object.storedWrite('reports/q3.md', bytes('Q3'))
    await agent.object.storedWrite('reports-old/q1.md', bytes('Q1'))

    expect(await agent.object.storedMkdir('drafts')).toBe(true)
    // Something is already there: no folder is added over it.
    expect(await agent.object.storedMkdir('reports')).toBe(true)

    expect(agent.r2.saved()).toEqual(['drafts/', 'reports-old/q1.md', 'reports/q3.md'])
    expect(await agent.object.storedEntry('drafts')).toEqual([])
    expect(await agent.object.storedEntry('reports')).toEqual([expect.objectContaining({ path: 'reports/q3.md', type: 'file', size: 2, mode: 0o644 })])
    expect(((await agent.object.storedEntry('')) as Array<{ path: string }>).map((entry) => entry.path)).toEqual(['drafts', 'reports', 'reports-old'])
    expect(await agent.object.storedEntry('plans')).toBeNull()

    expect(await agent.object.storedRemove('reports')).toBe(true)
    expect(agent.r2.saved()).toEqual(['drafts/', 'reports-old/q1.md'])
  })

  it('lists and removes a folder that R2 lists in several pages', async () => {
    const agent = runningAgent(false, 2)
    for (const name of ['mon', 'tue', 'wed', 'thu', 'fri']) await agent.object.storedWrite(`notes/${name}.md`, bytes(name))
    await agent.object.storedWrite('notes/archive/2025.md', bytes('last year'))

    const listed = (await agent.object.storedEntry('notes')) as Array<{ path: string; type: string }>
    expect(listed.map((entry) => `${entry.type} ${entry.path}`)).toEqual(['directory notes/archive', 'file notes/fri.md', 'file notes/mon.md', 'file notes/thu.md', 'file notes/tue.md', 'file notes/wed.md'])

    await agent.object.storedRemove('notes')
    expect(agent.r2.saved()).toEqual([])
  })

  it('refuses a write that would leave a file and a folder at one path', async () => {
    const agent = runningAgent(false)
    await agent.object.storedWrite('reports/q3.md', bytes('Q3'))

    // As codes: an error thrown in the object reaches its caller without its class.
    expect(await agent.object.storedWrite('reports', bytes('Q3'))).toBe('not-a-file')
    expect(await agent.object.storedWrite('reports/q3.md/notes.md', bytes('Q3'))).toBe('not-a-directory')
    expect(await agent.object.storedMkdir('reports/q3.md/attachments')).toBe('not-a-directory')
    expect(await agent.object.appendToFile('reports/q3.md/log.txt', bytes('Q3'))).toBe('not-a-directory')

    expect(agent.r2.saved()).toEqual(['reports/q3.md'])
  })

  it('lets the container restore in place without returning the full listing', async () => {
    const agent = runningAgent(false)
    const requests: Request[] = []
    Object.assign(agent.object, { containerFetch: async (req: Request) => {
      requests.push(req)
      return new Response(null, { status: 204 })
    } })

    await (agent.object as unknown as { restoreWorkspace(): Promise<void> }).restoreWorkspace()

    expect(requests).toHaveLength(1)
    expect(requests[0].headers.get('x-restore-budget-ms')).toBe('2000')
  })

  it('restores each entry as it was saved: a file with its mode and time, a folder, a link with its target, each with its version', async () => {
    const agent = runningAgent(false)
    agent.r2.seed('AGENTS.md', 'first', { mode: '600', mtime: String(Date.UTC(2026, 9, 22, 12)) }, { version: 'v1' })
    agent.r2.seed('drafts/', '', { mode: '700' }, { version: 'v2' })
    agent.r2.seed('latest.md', '', { link: 'AGENTS.md' }, { version: 'v3' })
    let restored: unknown[] = []
    const asked: string[] = []
    Object.assign(agent.object, {
      containerFetch: async (req: Request) => {
        asked.push(new URL(req.url).pathname)
        return listingContainer(agent.object, async (restore: Request) => {
          restored = ((await restore.json()) as { files: unknown[] }).files
          return new Response('restored')
        })(req)
      },
    })

    await (agent.object as unknown as { restoreWorkspace(): Promise<void> }).restoreWorkspace()

    // The container lists the saved files, then restores them.
    expect(asked).toEqual(['/list', '/restore'])
    expect(restored).toEqual([
      { path: 'AGENTS.md', size: 5, mode: 0o600, mtimeMs: Date.UTC(2026, 9, 22, 12), kind: 'file', version: 'v1' },
      { path: 'drafts', size: 0, mode: 0o700, kind: 'dir', version: 'v2' },
      { path: 'latest.md', size: 0, mode: 0o777, kind: 'symlink', target: 'AGENTS.md', version: 'v3' },
    ])
  })

  it('names in the restore the files that the container is to leave in R2', async () => {
    const agent = runningAgent(false)
    agent.r2.seed('AGENTS.md', 'Answer in one sentence.')
    // Larger than the container's disk budget.
    agent.r2.seed('media/launch.mp4', 'the bytes of a launch video', undefined, { size: 7 * 1024 ** 3 })
    let restore: { files: Array<{ path: string }>; cold: string[] } = { files: [], cold: [] }
    Object.assign(agent.object, {
      containerFetch: listingContainer(agent.object, async (req: Request) => {
        restore = (await req.json()) as typeof restore
        return new Response('restored')
      }),
    })

    await (agent.object as unknown as { restoreWorkspace(): Promise<void> }).restoreWorkspace()

    expect(restore.files.map((entry) => entry.path).sort()).toEqual(['AGENTS.md', 'media/launch.mp4'])
    expect(restore.cold).toEqual(['media/launch.mp4'])
  })

  it('restores a container listing too large to spread into a single call', async () => {
    const workspace = new SavedWorkspace(r2Bucket().bucket, OBJECT)
    const listed: ListedObject[] = Array.from({ length: 200_000 }, (_, i) => ({
      key: `report-${299_999 - i}.csv`, size: 1, version: 'v1', customMetadata: {},
    }))

    const files = await workspace.list(listed)

    expect(files).toHaveLength(listed.length)
    expect(files[0].path).toBe('report-100000.csv')
    expect(files[files.length - 1].path).toBe('report-299999.csv')
  })

  it("takes the container's listing in any order as its own: in key order, and without what a file at a path hides", async () => {
    const agent = runningAgent(false)
    agent.r2.seed('reports', 'a file that replaced the folder')
    agent.r2.seed('reports/q3.md', 'left from the folder')
    agent.r2.seed('AGENTS.md', 'Answer in one sentence.')
    const workspace = new SavedWorkspace(agent.r2.bucket, OBJECT)
    const listed = (await workspace.page(null)).objects.reverse()

    expect((await workspace.list(listed)).map((entry) => `${entry.kind} ${entry.path}`)).toEqual(['file AGENTS.md', 'file reports'])
    expect(agent.r2.saved()).toEqual(['AGENTS.md', 'reports'])
  })
})


describe('AgentDurableObject listing its agent', () => {
  /** A sleeping agent with one dashboard in its saved workspace and one session in the index. */
  function sleepingAgent() {
    const agent = runningAgent(false)
    Object.assign(agent.ctx, { container: { running: false } })
    const files = {
      'artifacts/sales/package.json': JSON.stringify({ name: 'Sales', scripts: { start: 'bun run server.ts' } }),
      'artifacts/sales/screenshot.png': 'png',
    }
    for (const [path, bytes] of Object.entries(files)) agent.r2.seed(path, bytes, { mode: '644', mtime: '1' })
    boot.mockReset()
    return agent
  }

  it('answers for a sleeping agent from its saved files and its session index, without booting the app', async () => {
    const { object, ctx } = sleepingAgent()
    await createObjectSessionIndexStorage(() => ctx.storage.sql as never).fill([
      { sessionId: 'weekly-report', meta: null, transcript: { mtimeMs: Date.parse('2026-11-12T09:30:00Z'), birthtimeMs: 1, size: 200 } },
    ])

    const outcome = await object.actorCall('listing', [])

    expect(boot).not.toHaveBeenCalled()
    expect(outcome).toMatchObject({
      value: {
        live: { container: { status: 'stopped' }, activeSessionIds: [], awaitingSessionIds: [], openRequests: [], pendingReviews: [] },
        sessions: { sessionIds: ['weekly-report'], sessionCount: 1, lastActivityAt: new Date('2026-11-12T09:30:00Z') },
        artifacts: { dashboards: [{ slug: 'sales', name: 'Sales', hasScreenshot: true }] },
        refreshingWidgets: [],
      },
    })
  })

  it("asks the agent's actor once this object has run it, or while a container runs: it may hold live state", async () => {
    const booted = sleepingAgent()
    await booted.object.actorCall('live', [])
    expect(await booted.object.actorCall('listing', [])).toEqual({ value: 'from the actor' })

    const running = sleepingAgent()
    Object.assign(running.ctx, { container: { running: true } })
    expect(await running.object.actorCall('listing', [])).toEqual({ value: 'from the actor' })
    expect(boot).toHaveBeenCalled()
  })

  it("reads the container's status again when the container exits by itself, once this object has run the actor", async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const exit = (object: unknown) => (object as { onContainerExit(outcome: string): void }).onContainerExit('code 137')

    const asleep = sleepingAgent()
    syncContainerStatus.mockClear()
    exit(asleep.object)
    await vi.waitFor(() => expect(log).toHaveBeenCalled())
    expect(syncContainerStatus).not.toHaveBeenCalled()

    const booted = sleepingAgent()
    await booted.object.actorCall('live', [])
    expect(syncContainerStatus).toHaveBeenCalledTimes(1)
    exit(booted.object)
    await vi.waitFor(() => expect(syncContainerStatus).toHaveBeenCalledTimes(2))
    log.mockRestore()
  })

  it("reads the container's status once for each actor: a new actor of the same object reads it again", async () => {
    const { object } = sleepingAgent()
    syncContainerStatus.mockClear()

    await object.actorCall('live', [])
    await object.actorCall('live', [])
    expect(syncContainerStatus).toHaveBeenCalledTimes(1)

    // The object's actor was let go, and its next call makes another, which knows nothing of the container yet.
    actors.delete(object)
    await object.actorCall('live', [])
    expect(syncContainerStatus).toHaveBeenCalledTimes(2)
  })

  it('lets its actor go when its agent is deleted, with its saved files and its session index', async () => {
    const { object, r2 } = sleepingAgent()
    const slug = (object as unknown as { agentSlug(): string }).agentSlug()
    const dispose = vi.fn(async () => {})
    // The object runs the agent here: its actor may hold live sessions and parked reviews.
    objectActor(slug, object, () => ({ slug, dispose }) as unknown as CloudflareAgentActorDO)

    await object.purgeWorkspace()

    expect(dispose).toHaveBeenCalledOnce()
    expect(heldObjectActor(slug)).toBeUndefined()
    expect(r2.objects.size).toBe(0)
  })

  it('purges legacy file paths and held bytes on deletion, also when a purge is retried', async () => {
    const { object, ctx } = sleepingAgent()
    const sql = ctx.storage.sql
    const legacy = ['workspace_file', 'workspace_meta', 'workspace_pending', 'workspace_held', 'workspace_cold']
    for (const table of legacy) sql.exec(`CREATE TABLE ${table} (value BLOB)`)
    sql.exec('INSERT INTO workspace_file VALUES (?)', 'old-report.md')
    sql.exec('INSERT INTO workspace_held VALUES (?)', new TextEncoder().encode('unuploaded file contents').buffer)

    await object.purgeWorkspace()
    await object.purgeWorkspace()

    expect(sql.exec("SELECT name FROM sqlite_master WHERE name LIKE 'workspace_%'").toArray()).toEqual([])
  })

  it('asks the actor when the reading without it fails', async () => {
    const { object, ctx } = sleepingAgent()
    // The object's SQLite refuses the index's statements.
    const exec = ctx.storage.sql.exec
    ctx.storage.sql.exec = (query: string, ...bindings: unknown[]) => {
      if (query.includes('agent_session')) throw new Error('disk I/O error')
      return exec(query, ...bindings)
    }
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})

    expect(await object.actorCall('listing', [])).toEqual({ value: 'from the actor' })
    expect(logged).toHaveBeenCalled()
    logged.mockRestore()
  })
})

describe('AgentDurableObject agent name', () => {
  const kv = () => {
    const values = new Map<string, unknown>()
    return { get: (key: string) => values.get(key), put: (key: string, value: unknown) => void values.set(key, value), delete: (key: string) => values.delete(key) }
  }
  const objectWith = (id: { name?: string; toString(): string }, store: ReturnType<typeof kv>) => {
    const object = Object.create(AgentDurableObject.prototype) as Record<string, unknown>
    Object.assign(object, { ctx: { id, storage: { kv: store } } })
    return object as unknown as { agentSlug(): string; agentName(): string }
  }

  it('keeps the name it was first reached by, for a later instance reached by id', () => {
    const store = kv()
    const named = { name: 'sales', toString: () => '92fe3b64fead0000' }
    // What the constructor does for an instance reached by name.
    if (named.name) store.put('agent-name', named.name)
    expect(objectWith(named, store).agentSlug()).toBe('sales')

    const byId = { toString: () => '92fe3b64fead0000' }
    expect(objectWith(byId, store).agentSlug()).toBe('sales')
  })

  it('refuses to act for an agent when it was only ever reached by id', () => {
    const byId = { toString: () => '92fe3b64fead0000' }
    expect(() => objectWith(byId, kv()).agentSlug()).toThrow(/reached by id/)
    expect(objectWith(byId, kv()).agentName()).toBe('92fe3b64')
  })
})

describe('SavedWorkspace reading a link while its agent sleeps', () => {
  const linked = async () => {
    const r2 = r2Bucket()
    const workspace = new SavedWorkspace(r2.bucket, OBJECT)
    await workspace.write('reports/q3.csv', new TextEncoder().encode('region,revenue\nwest,120\n'))
    const link = (path: string, target: string) => r2.seed(path, '', { link: target })
    link('latest.csv', 'reports/q3.csv')
    link('reports/again.csv', '../latest.csv')
    link('outside.csv', '../../etc/passwd')
    link('loop-a', 'loop-b')
    link('loop-b', 'loop-a')
    return workspace
  }

  it('reads a relative link to a file, and a link to that link, as the file at the link path', async () => {
    const workspace = await linked()
    expect(await workspace.entry('latest.csv')).toMatchObject({ name: 'latest.csv', path: 'latest.csv', type: 'file', size: 24 })
    const read = await workspace.read('reports/again.csv')
    expect(await new Response(read!.stream).text()).toBe('region,revenue\nwest,120\n')
  })

  it('finds nothing at a link out of the workspace or in a loop, and lists no link', async () => {
    const workspace = await linked()
    expect(await workspace.entry('outside.csv')).toBeNull()
    expect(await workspace.read('loop-a')).toBeNull()
    expect(((await workspace.entry('')) as Array<{ path: string }>).map((entry) => entry.path)).toEqual(['reports'])
  })

  it('resolves a link target against the link folder, inside the workspace only', () => {
    expect(linkTarget('a/b/link', '../c.txt')).toBe('a/c.txt')
    expect(linkTarget('link', '/workspace/a.txt')).toBe('a.txt')
    expect(linkTarget('link', '/etc/passwd')).toBeNull()
    expect(linkTarget('a/link', '../../x')).toBeNull()
  })
})


describe('inactivityTimeoutMs', () => {
  it('runs a container past the auto-sleep timeout, and as long as the runtime allows when auto-sleep is off', () => {
    expect(inactivityTimeoutMs(30 * 60_000)).toBe(35 * 60_000)
    expect(inactivityTimeoutMs(120 * 60_000)).toBe(125 * 60_000)
    expect(inactivityTimeoutMs(24 * 60 * 60_000)).toBe(6 * 60 * 60_000)
    expect(inactivityTimeoutMs(0)).toBe(6 * 60 * 60_000)
  })
})

// The shared contract over the real file ops, object and saved workspace of a sleeping agent.
describeFileOpsContract('Cloudflare file ops while the agent sleeps', () => {
  const { object } = runningAgent(false)
  return { files: createCloudflareFileOps(async () => null, sleepingStoreOn(async (run) => run(object))), dispose: () => {} }
})

describe("AgentDurableObject as its agent's idle timer", () => {
  it('writes the alarm once per window: a later deadline keeps the earlier check, an earlier one moves it', async () => {
    const alarms: Array<number | null> = []
    const object = Object.create(AgentDurableObject.prototype) as AgentDurableObject & Record<string, unknown>
    Object.assign(object, {
      ctx: { id: { name: 'sales agent' }, storage: { setAlarm: async (at: number) => void alarms.push(at), deleteAlarm: async () => void alarms.push(null) } },
      idleCheckAt: null,
    })

    object.scheduleIdleCheckBy(30 * 60_000)
    object.scheduleIdleCheckBy(31 * 60_000)
    object.scheduleIdleCheckBy(32 * 60_000)
    expect(alarms).toEqual([30 * 60_000])

    object.scheduleIdleCheckBy(20 * 60_000)
    expect(alarms).toEqual([30 * 60_000, 20 * 60_000])

    // A stop clears it; the next start's first mark sets it again.
    await object.cancelIdleCheck()
    object.scheduleIdleCheckBy(50 * 60_000)
    expect(alarms).toEqual([30 * 60_000, 20 * 60_000, null, 50 * 60_000])
  })
})

describe('SavedWorkspace writing a large file from a stream', () => {
  it('stores the file at its path, in parts of one size, with its mode', async () => {
    const r2 = r2Bucket()
    const workspace = new SavedWorkspace(r2.bucket, OBJECT)
    const bytes = new Uint8Array(20 * 1024 * 1024 + 123)
    for (let i = 0; i < bytes.length; i++) bytes[i] = i % 251
    let at = 0
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (at >= bytes.length) return controller.close()
        const size = Math.min(3 * 1024 * 1024 + 7, bytes.length - at)
        controller.enqueue(bytes.slice(at, at + size))
        at += size
      },
    })

    await workspace.writeStream('data/export.bin', body, 0o600)

    expect(r2.saved()).toEqual(['data/export.bin'])
    expect(Buffer.compare(Buffer.from(r2.objects.get(`${FILES}data/export.bin`)!.bytes), Buffer.from(bytes))).toBe(0)
    expect(r2.metadata('data/export.bin')).toMatchObject({ mode: '600' })
    expect(await workspace.entry('data/export.bin')).toMatchObject({ size: bytes.length, mode: 0o600 })
  })

  it('refuses a stream over a folder before it reads it', async () => {
    const workspace = new SavedWorkspace(r2Bucket().bucket, OBJECT)
    await workspace.mkdir('data')
    let pulled = false
    // No buffer: the stream is pulled only when something reads it.
    const body = new ReadableStream<Uint8Array>({ pull: () => void (pulled = true) }, { highWaterMark: 0 })
    await expect(workspace.writeStream('data', body)).rejects.toMatchObject({ code: 'not-a-file' })
    expect(pulled).toBe(false)
  })
})

describe("SavedWorkspace saving a container's file that is too large for one put", () => {
  const video = 'the bytes of a launch video'
  const stream = (text: string) => new Response(text).body!
  /** A saved workspace whose R2 takes at most 16 bytes in one put. */
  const small = () => {
    const r2 = r2Bucket()
    const put = vi.spyOn(r2.bucket, 'put')
    return { r2, put, workspace: new SavedWorkspace(r2.bucket, OBJECT, 16) }
  }

  it('stores it in parts with its mode, and keeps the stored copy when it is not as long as the container found', async () => {
    const { r2, put, workspace } = small()

    await workspace.save({ path: 'media/launch.mp4', size: video.length, mode: 0o600, kind: 'file' }, stream(video))

    expect(put).not.toHaveBeenCalled()
    expect(r2.text('media/launch.mp4')).toBe(video)
    expect(r2.metadata('media/launch.mp4')).toEqual({ mode: '600' })

    await expect(workspace.save({ path: 'media/launch.mp4', size: 40, mode: 0o600, kind: 'file' }, stream('cut short while it was read'))).rejects.toThrow('not 40')
    expect(r2.text('media/launch.mp4')).toBe(video)
  })

  it('puts one staged at the path of a cold file in place in parts too', async () => {
    const { r2, put, workspace } = small()
    r2.seed('media/launch.mp4', video, { mode: '644' })
    r2.seed('final-cut', 'the final cut of the launch video', { mode: '600' }, { prefix: STAGED })

    await workspace.runJob({ key: 'media/launch.mp4', version: null, staged: 'final-cut', target: null, targetVersion: null })

    expect(put).not.toHaveBeenCalled()
    expect(r2.staged()).toEqual([])
    expect(r2.text('media/launch.mp4')).toBe('the final cut of the launch video')
    expect(r2.metadata('media/launch.mp4')).toEqual({ mode: '600' })
  })
})

describe('AgentDurableObject and the pack of its workspace', () => {
  const GENERATION = '00000000-0000-4000-8000-000000000001'
  const PACKS = `agents/${OBJECT}/pack/`
  type Internals = { onContainerExit(outcome: string): void; restoreWorkspace(): Promise<boolean>; storeLock: Promise<unknown> }
  const internalsOf = (object: AgentDurableObject) => object as unknown as Internals
  const kvOf = (ctx: object) => (ctx as { storage: { kv: { get(key: string): unknown; put(key: string, value: unknown): void } } }).storage.kv
  /** An agent whose container is up and stores a pack as it stops. */
  const stopping = () => {
    const agent = runningAgent(false)
    const container = { running: true }
    Object.assign(agent.ctx, { container })
    agent.r2.seed(`${GENERATION}.tar.zst`, 'the pack', undefined, { prefix: PACKS })
    agent.r2.seed(`${GENERATION}.json`, '{"entries":[]}', undefined, { prefix: PACKS })
    return { ...agent, container }
  }
  const packKeys = (r2: { bucket: { keys(): string[] } }) => r2.bucket.keys().filter((key) => key.startsWith(PACKS)).sort()

  it('stores and serves a pack beside the files, and serves no other name there', async () => {
    const { r2 } = runningAgent(false)
    const serve = (req: Request) => serveWorkspaceRequest(req, { WORKSPACES: r2.bucket } as unknown as Env, OBJECT)

    expect((await serve(request(`/pack/${GENERATION}.tar.zst`, { method: 'PUT', body: 'the pack' }))).status).toBe(204)

    expect(await (await serve(request(`/pack/${GENERATION}.tar.zst`))).text()).toBe('the pack')
    expect((await serve(request('/pack/notes.tar.zst'))).status).toBe(404)
    expect(r2.bucket.keys()).toEqual([`${PACKS}${GENERATION}.tar.zst`])
  })

  it('serves a range of a pack with the whole pack\'s size, so the container can download it in parts', async () => {
    const { r2 } = runningAgent(false)
    const serve = (req: Request) => serveWorkspaceRequest(req, { WORKSPACES: r2.bucket } as unknown as Env, OBJECT)
    await serve(request(`/pack/${GENERATION}.tar.zst`, { method: 'PUT', body: 'the bytes of a pack' }))

    const part = await serve(request(`/pack/${GENERATION}.tar.zst`, { headers: { range: 'bytes=4-8' } }))
    // A range past the end is cut at the end, as a file read is.
    const last = await serve(request(`/pack/${GENERATION}.tar.zst`, { headers: { range: 'bytes=13-99' } }))

    expect([part.status, part.headers.get('content-range'), await part.text()]).toEqual([206, 'bytes 4-8/19', 'bytes'])
    expect([last.status, last.headers.get('content-range'), await last.text()]).toEqual([206, 'bytes 13-18/19', 'a pack'])
  })

  it("makes a sealed pack the next start's once the container has exited cleanly", async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const agent = stopping()
    await agent.object.sealPack(GENERATION, ['media/launch.mp4'])
    expect(kvOf(agent.ctx).get('workspace-pack')).toBeUndefined()

    agent.container.running = false
    internalsOf(agent.object).onContainerExit('code 0')

    expect(kvOf(agent.ctx).get('workspace-pack')).toEqual({ generation: GENERATION, changed: ['media/launch.mp4'] })
  })

  it('removes every other pack once a newer one is current: the one the start took, and one a failed stop never sealed', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const agent = stopping()
    const NEWER = '00000000-0000-4000-8000-000000000002'
    agent.r2.seed(`${NEWER}.tar.zst`, 'the newer pack', undefined, { prefix: PACKS })
    agent.r2.seed(`${NEWER}.json`, '{"entries":[]}', undefined, { prefix: PACKS })
    agent.r2.seed('00000000-0000-4000-8000-000000000003.tar.zst', 'a pack never sealed', undefined, { prefix: PACKS })
    await agent.object.sealPack(NEWER, [])

    agent.container.running = false
    internalsOf(agent.object).onContainerExit('code 0')

    await vi.waitFor(() => expect(packKeys(agent.r2)).toEqual([`${PACKS}${NEWER}.json`, `${PACKS}${NEWER}.tar.zst`]))
  })

  it('forgets at a start a seal whose exit no instance saw, so a later clean exit does not make it current', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const agent = stopping()
    await agent.object.sealPack(GENERATION, [])
    // The object restarts before that container exits, so no instance sees the exit. The next start copies the files one by one.
    Object.assign(agent.object, { containerFetch: listingContainer(agent.object, async () => new Response('restored')) })
    expect(await internalsOf(agent.object).restoreWorkspace()).toBe(true)

    internalsOf(agent.object).onContainerExit('code 0')

    expect(kvOf(agent.ctx).get('workspace-pack')).toBeUndefined()
  })

  it('drops a sealed pack when the container did not exit cleanly: it may have saved more after it', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const agent = stopping()
    await agent.object.sealPack(GENERATION, [])

    agent.container.running = false
    internalsOf(agent.object).onContainerExit('Error: exit code 137')

    expect(kvOf(agent.ctx).get('workspace-pack')).toBeUndefined()
    await vi.waitFor(() => expect(packKeys(agent.r2)).toEqual([]))
  })

  it('removes the pack its start took on an exit with no seal', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const agent = stopping()

    agent.container.running = false
    internalsOf(agent.object).onContainerExit('Error: exit code 137')

    await vi.waitFor(() => expect(packKeys(agent.r2)).toEqual([]))
  })

  it('refuses a seal from a container that is gone', async () => {
    const agent = runningAgent(false)

    await expect(agent.object.sealPack(GENERATION, [])).rejects.toThrow('is not running')
  })

  it('names each path every write while the agent sleeps changes, so the next start reads it from the store', async () => {
    // Nothing else compares a restored pack with R2: a write that skips this leaves the next start an old copy.
    const agent = runningAgent(false)
    kvOf(agent.ctx).put('workspace-pack', { generation: GENERATION, changed: [] })
    const encode = (text: string) => new TextEncoder().encode(text)

    await agent.object.storedWrite('notes.md', encode('# Notes v2'))
    await agent.object.storedRemove('reports')
    await agent.object.storedWriteStream('data/export.csv', new Response('name,email').body!)
    expect(await agent.object.appendToFile('logs/run.log', encode('started'))).toBe('done')
    await agent.object.storedMkdir('drafts')
    await agent.object.storedWrite('notes.md', encode('# Notes v3'))

    expect(kvOf(agent.ctx).get('workspace-pack')).toEqual({ generation: GENERATION, changed: ['notes.md', 'reports', 'data/export.csv', 'logs/run.log', 'drafts'] })
  })

  it('picks what a pack plans to hold as a start does: what does not fit the disk is left out', async () => {
    const { r2 } = runningAgent(false)
    const serve = (req: Request) => serveWorkspaceRequest(req, { WORKSPACES: r2.bucket } as unknown as Env, OBJECT)
    const files = [{ path: 'AGENTS.md', size: 23 }, { path: 'media/launch.mp4', size: 7 * 1024 ** 3 }]

    const plan = await serve(request('/pack/plan', { method: 'POST', body: JSON.stringify({ files }) }))

    expect(await plan.json()).toEqual({ cold: ['media/launch.mp4'] })
    expect((await serve(request('/pack/plan', { method: 'POST', body: JSON.stringify({ files: [{ path: '../notes.md', size: 1 }] }) }))).status).toBe(400)
  })

  it('restores from the pack with the changed paths as the store holds them now, and takes a pack only once', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const agent = runningAgent(false)
    agent.r2.seed('notes.md', '# Notes v2', { mode: '644' }, { version: 'v9' })
    agent.r2.seed('AGENTS.md', 'Answer in one sentence.')
    // The pack's files: one that no longer fits the disk next to the changed notes.md is left cold.
    agent.r2.seed(`${GENERATION}.json`, JSON.stringify({ entries: [
      { path: 'AGENTS.md', kind: 'file', mode: 420, size: 23, packed: true },
      { path: 'notes.md', kind: 'file', mode: 420, size: 7, packed: true },
      { path: 'media/launch.mp4', kind: 'file', mode: 420, size: 7 * 1024 ** 3, packed: false },
    ] }), undefined, { prefix: PACKS })
    kvOf(agent.ctx).put('workspace-pack', { generation: GENERATION, changed: ['notes.md', 'reports'] })
    const asked: string[] = []
    let sent: unknown
    Object.assign(agent.object, {
      containerFetch: listingContainer(agent.object, async (req: Request) => {
        asked.push(new URL(req.url).pathname)
        if (new URL(req.url).pathname === '/restore-pack') sent = await req.json()
        return Response.json({ summary: 'unpacked 2 entries' })
      }),
    })

    expect(await internalsOf(agent.object).restoreWorkspace()).toBe(true)

    expect(asked).toEqual(['/restore-pack'])
    expect(sent).toEqual({ generation: GENERATION, changed: ['notes.md', 'reports'], files: [{ path: 'notes.md', size: 10, mode: 0o644, kind: 'file', version: 'v9' }], cold: ['media/launch.mp4'] })
    expect(kvOf(agent.ctx).get('workspace-pack')).toBeUndefined()
    // The pack this start took is removed once the restore has read it.
    await vi.waitFor(() => expect(packKeys(agent.r2)).toEqual([]))
    // The next start has no pack: it copies the files one by one.
    expect(await internalsOf(agent.object).restoreWorkspace()).toBe(true)
    expect(asked).toEqual(['/restore-pack', '/restore'])
  })

  it('reports the first failure when the restore from the pack worked only on a retry', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const agent = runningAgent(false)
    agent.r2.seed(`${GENERATION}.json`, JSON.stringify({ entries: [{ path: 'AGENTS.md', kind: 'file', mode: 420, size: 23, packed: true }] }), undefined, { prefix: PACKS })
    kvOf(agent.ctx).put('workspace-pack', { generation: GENERATION, changed: [] })
    Object.assign(agent.object, { containerFetch: async () => Response.json({ summary: 'unpacked 2 entries', firstError: 'unpacking stopped after 512 bytes of the pack' }) })

    expect(await internalsOf(agent.object).restoreWorkspace()).toBe(true)

    expect(captureException).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining('unpacking stopped after 512 bytes of the pack') }),
      expect.objectContaining({ tags: { component: 'agent-object', operation: 'restore-pack-retry' }, level: 'warning' }),
    )
  })

  it('answers false and reports it when the restore from the pack fails, so the start goes on with a fresh container', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const agent = runningAgent(false)
    kvOf(agent.ctx).put('workspace-pack', { generation: GENERATION, changed: [] })
    Object.assign(agent.object, { containerFetch: async () => new Response('tar exited with 2', { status: 500 }) })

    expect(await internalsOf(agent.object).restoreWorkspace()).toBe(false)

    expect(captureException).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({ tags: { component: 'agent-object', operation: 'restore-pack' } }))
    expect(kvOf(agent.ctx).get('workspace-pack')).toBeUndefined()
  })

  it('takes no pack whose manifest does not parse: the start goes on with a fresh container', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const agent = runningAgent(false)
    agent.r2.seed(`${GENERATION}.json`, JSON.stringify({ entries: [{ path: 'notes.md', kind: 'file', mode: 420, packed: true }] }), undefined, { prefix: PACKS })
    kvOf(agent.ctx).put('workspace-pack', { generation: GENERATION, changed: [] })
    const asked: string[] = []
    Object.assign(agent.object, { containerFetch: async (req: Request) => {
      asked.push(new URL(req.url).pathname)
      return new Response('restored')
    } })

    expect(await internalsOf(agent.object).restoreWorkspace()).toBe(false)

    expect(asked).toEqual([])
  })
})
