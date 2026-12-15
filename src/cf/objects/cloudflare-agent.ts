/**
 * One agent's Durable Object. It owns the agent's Cloudflare Container, which SuperAgent's
 * cloudflare-container runner starts and stops through the contract in cloudflare-container-control.ts.
 *
 * The container's disk is empty on every start, so the workspace lives in R2 between runs: one
 * object per file, at the file's path (lib/saved-workspace.ts). It is restored before the agent
 * launches; the container saves each change a moment after it happens, and the whole workspace
 * again before it stops. While the agent sleeps, its files are read and written here (the stored*
 * methods). This object decides when the saved files may change.
 *
 * The container app uses the durable_object scheduling policy: this object starts its container on
 * the image the current deploy names, and Cloudflare never rolls a running container onto a new
 * image. A running container keeps its image until it stops; the next start uses the new one.
 *
 * The agent's actor runs here too: its ops come from the rest of the org as RPC calls
 * (`CloudflareAgentActor`), and this object boots SuperAgent to serve them. Calls the actor makes back to
 * the host stay in this isolate, which shares the org's database and AppState. The agent's idle
 * check runs on this object's alarm, which outlives the isolate.
 */
import { deploymentCatalog, resolveResourceLevel } from '@shared/lib/container/resource-levels'
import { DurableObject, type Container, type DurableObjectState, type SqlStorage, type WorkerWebSocket } from 'cloudflare:workers'
import { ASLEEP_HEADER, sleepingStoreOn, type AgentCalls, type ByteRange, type StoredEntry, type StoredRefusal } from '../cloudflare-container-control'
import { WorkspaceFileError } from '@shared/lib/agent-actor/workspace-path'
import type { AgentListing, AgentLiveSummary } from '@shared/lib/agent-actor/types'
import { runActorOp, runAsAgentObject, type ActorOutcome } from './cloudflare-agent-actor'
import { evictObjectActor } from './object-actors'
import { checkedCall, restartIfOlder, type Checked, type Restarting } from '../lib/object-version'
import { needsLiveConnections, serveInTaskManager } from './cloudflare-task-manager'
import { captureException } from '@shared/lib/error-reporting'
import { containerSnapshotFrom, snapshotStartCommand, type ContainerSnapshot } from '../lib/container-snapshot'
import { SavedWorkspace, inPool, isSavedKey, type ListedObject, type WorkspaceFile, type WorkspaceJob, type WorkspaceMove } from '../lib/saved-workspace'
import { workspaceMoveSchema, workspacePackManifestSchema, workspacePackPlanSchema, workspacePackSealSchema, workspaceRemovalSchema } from '../lib/saved-workspace-schema'
import type { Env } from '../index'
import type { CloudflareAgentActorDO } from './cloudflare-agent-actor-do'
import { nearStorage } from '../lib/object-location'

// The agent server's port: the image's PORT, SuperAgent's CONTAINER_INTERNAL_PORT. Not imported:
// this module loads when the Worker starts, and the container client pulls in too much for that.
const CONTAINER_INTERNAL_PORT = 3000
// container/cf-workspace-server.mjs: restores and saves /workspace, launches the agent, and adds to its files.
// The image starts as root here (container/Dockerfile): cf-workspace-start.sh leaves a root helper
// for the one mount of /workspace, then gamut-start opens /dev/fuse and runs the cf-workspace-server as claude.
const WORKSPACE_SERVER_PORT = 8090
const WORKSPACE_SERVER = ['/opt/gamut/cloudflare/cf-workspace-start.sh']
// How often a boot checks whether a port in the starting container answers, and for how long.
const PORT_POLL_MS = 50
const PORT_WAIT_MS = 120_000
// How long a start waits for a container it destroyed to exit.
const EXIT_WAIT_MS = 30_000
// How long a stop waits for the container to exit after asking it to: the container's own limits
// (container/cf-workspace-service.mjs) for the agent's exit (10 s) and the last save and pack
// (5 min), with a margin. A start or a write in the meantime waits for the stop.
const STOP_WAIT_MS = 6 * 60_000
// How long a failed start waits for its container to say where it ran, for the report.
const LOCATION_WAIT_MS = 2_000
// How often and how far apart a container is asked whether it launched the agent, before its silence counts as no answer.
const STATE_TRIES = 3
const STATE_RETRY_MS = 200
// The longest the runtime lets a container run on after its object goes quiet.
const MAX_INACTIVITY_TIMEOUT_MS = 6 * 60 * 60_000
// How much later than the agent's auto-sleep the runtime may stop its container: SuperAgent's idle check sleeps it first, with a save.
const INACTIVITY_MARGIN_MS = 5 * 60_000

/**
 * How long the runtime keeps a container running after its object goes quiet: past the agent's
 * auto-sleep timeout, so SuperAgent's own idle check sleeps the agent first, and as long as the
 * runtime allows when auto-sleep is off (0).
 */
export function inactivityTimeoutMs(autoSleepMs: number): number {
  return autoSleepMs > 0 ? Math.min(autoSleepMs + INACTIVITY_MARGIN_MS, MAX_INACTIVITY_TIMEOUT_MS) : MAX_INACTIVITY_TIMEOUT_MS
}
// The agent's slug, kept in storage: an instance reached by id (a container's call) has no name of its own.
const AGENT_NAME_KEY = 'agent-name'
// A sleeping agent as its actor reports it: a stopped container, and nothing running or waiting.
const ASLEEP_LIVE: AgentLiveSummary = {
  container: { status: 'stopped', port: null, healthWarnings: [], missingDrives: [], stale: false, idleSince: null },
  activeSessionIds: [],
  awaitingSessionIds: [],
  openRequests: [],
  pendingReviews: [],
}
// 2 vCPU: on standard-1 (1/2 vCPU) creating a session in the container took about 5.7 s, here about 2.5 s.
// A deployment picks another size with AGENT_INSTANCE_TYPE.
const INSTANCE = 'standard-3'
// The hosts the container calls this deploy on: the API, and the saved workspace's bytes.
const HOST = 'host.internal'
const WORKSPACE = 'workspace.internal'
// The container's requests for one saved entry: under the files, or held until it has exited.
const SAVED = /^\/(files|held)\/(.+)$/
const BYTE_RANGE = /^bytes=(\d+)-(\d+)$/
// On a start the container copies files to its disk for about this long, and leaves the rest in R2
// until the agent uses them (container/cold-files.mjs). A deployment picks another time with
// RESTORE_BUDGET_MS, up to the most a start should spend on it.
const DEFAULT_RESTORE_BUDGET_MS = 2_000
const MAX_RESTORE_BUDGET_MS = 3_000
// What a start from the pack spends per file, measured in an agent container (2026-12-07): with the
// download in parts, a 300 MiB pack restored at 112 to 166 MiB a second, held back by unpacking and
// writing, not the download; files unpack at about 7,500 a second. A file counts at its own size, not
// its packed size: text packs smaller, so it costs less than this.
const RESTORE_BYTES_PER_SECOND = 100 * 1024 ** 2
const RESTORE_FILES_PER_SECOND = 7_500
// What the agent reads when it starts: its settings, skills, memory and session records (.claude),
// its dashboards (artifacts), and the files named here. A start copies these before any other
// file, so that it reads none of them over the network.
const READ_AT_START_FOLDERS = ['.claude/', 'artifacts/']
const READ_AT_START_FILES = ['AGENTS.md', 'CLAUDE.md', '.env', '.superagent-sessions.json', '.superagent-warm-profile.json', '.slash-commands.json', 'bookmarks.json']
const readAtStart = (path: string) => READ_AT_START_FILES.includes(path) || READ_AT_START_FOLDERS.some((folder) => path.startsWith(folder))
// The cf-workspace-server serves a cold file's bytes by fetching the store, so a save's reads of
// cold files and that serving fetch both draw on the libuv thread pool. Sized well above the save
// scan's read concurrency (container/workspace-scan.mjs inPool, 32, with an incremental save able
// to overlap a stop scan) so a burst of blocking FUSE reads cannot starve the connect the serving
// path needs. Passed at start so it reaches a snapshot start too, which does not apply image env.
const WORKSPACE_SERVER_THREADPOOL = '128'
// The saved workspace's pending jobs (SavedWorkspace.runJob), in the order they were made: the
// moves and removals of the running container's saves while they run, and its changes at the paths
// of its cold files, which wait until no container is up.
const JOBS_TABLE = 'workspace_jobs'
const JOBS_SCHEMA = `CREATE TABLE IF NOT EXISTS ${JOBS_TABLE} (id INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT NOT NULL, version TEXT, staged TEXT, target TEXT, target_version TEXT)`
// The workspace's pack (container/workspace-pack.mjs): the one the next start may restore from, with
// the paths changed in the saved files since it was made; and the one a container stored on its way
// out, which becomes current only once it has exited cleanly.
const PACK_KEY = 'workspace-pack'
const PACK_PENDING_KEY = 'workspace-pack-pending'
// Past this many changed paths a pack saves too little: the next start copies the files one by one.
const PACK_CHANGED_MAX = 500
// The container's requests for a pack and its manifest, by generation.
const PACK = /^\/pack\/([0-9a-f-]{36}\.(?:tar\.zst|json))$/
type PackRecord = { generation: string; changed: string[] }
// The first idle check after a launch; from then on the agent's idle alarm sets each next one.
const FIRST_IDLE_CHECK_MS = 60_000
// A failed idle check is tried again after a wait that doubles up to this.
const IDLE_CHECK_RETRY_MAX_MS = 15 * 60_000

/** The time a start may spend copying files, from a deployment's RESTORE_BUDGET_MS. */
export function restoreBudgetMs(value: string | undefined): number {
  const ms = Number(value?.trim() || NaN)
  return Number.isFinite(ms) && ms >= 0 ? Math.min(ms, MAX_RESTORE_BUDGET_MS) : DEFAULT_RESTORE_BUDGET_MS
}

/** How long a start takes to copy `file` to its disk, in ms. */
const restoreCostMs = (file: WorkspaceFile) => (file.size / RESTORE_BYTES_PER_SECOND + 1 / RESTORE_FILES_PER_SECOND) * 1000

/**
 * The files a start leaves in R2 (its cold files). The container copies the others to its disk:
 * first the files the agent reads at its start, then the smallest first, while copying them fits
 * `budgetMs`. Smallest first keeps the most files on the disk for the time, so the fewest are read
 * over the network later.
 */
export function coldFiles(files: WorkspaceFile[], budgetMs = DEFAULT_RESTORE_BUDGET_MS): WorkspaceFile[] {
  const cold: WorkspaceFile[] = []
  let spentMs = 0
  const copyOrder = files
    .filter((file) => (file.kind ?? 'file') === 'file')
    .sort((a, b) => Number(readAtStart(b.path)) - Number(readAtStart(a.path)) || a.size - b.size)
  for (const file of copyOrder) {
    const costMs = restoreCostMs(file)
    if (spentMs + costMs > budgetMs) cold.push(file)
    else spentMs += costMs
  }
  return cold
}

/**
 * The container's requests to http://workspace.internal: the pages of its listing of the saved
 * files, the bytes of the files it restores or left in R2, and its saves of what changed. They run
 * in the Worker (AgentContainerOutbound is a Worker entrypoint), between the container and R2, never
 * through the agent's object: a large save neither fills its memory nor holds its one thread. Only
 * removals and held changes reach the object, as its pending jobs.
 */
export async function serveWorkspaceRequest(request: Request, env: Env, objectId: string): Promise<Response> {
  const { pathname, searchParams } = new URL(request.url)
  if (pathname === '/warm' && request.method === 'GET') return new Response(null, { status: 204 })
  const workspace = new SavedWorkspace(env.WORKSPACES, objectId)
  const agentObject = () => env.AGENT.get(env.AGENT.idFromString(objectId))
  if (pathname === '/list' && request.method === 'GET') {
    const folder = searchParams.get('folder')
    if (folder && !(folder.endsWith('/') && isSavedKey(folder))) return new Response('malformed folder', { status: 400 })
    return Response.json(await workspace.page(folder, searchParams.get('cursor') ?? undefined))
  }
  if (pathname === '/remove' && request.method === 'POST') {
    // The agent's own code can reach this endpoint: only keys inside the workspace are removed.
    const removal = workspaceRemovalSchema.safeParse(await request.json().catch(() => null))
    if (!removal.success) return new Response('malformed entries', { status: 400 })
    await agentObject().removeSaved(removal.data.entries.map(({ key, version }) => ({ key, version: version ?? null })), removal.data.afterExit)
    return new Response(null, { status: 204 })
  }
  const pack = PACK.exec(pathname)
  if (pack && request.method === 'PUT' && request.body) {
    await workspace.savePack(pack[1], request.body)
    return new Response(null, { status: 204 })
  }
  if (pack && request.method === 'GET') {
    // A range with both ends: the container downloads a large pack in parts, several at once.
    const range = BYTE_RANGE.exec(request.headers.get('range') ?? '')
    const start = range ? Number(range[1]) : 0
    const object = await workspace.packBytes(pack[1], range ? { offset: start, length: Number(range[2]) - start + 1 } : undefined)
    if (!object) return new Response(null, { status: 404 })
    if (!range) return new Response(object.body)
    const end = Math.min(Number(range[2]), object.size - 1)
    return new Response(object.body, { status: 206, headers: { 'content-range': `bytes ${start}-${end}/${object.size}` } })
  }
  if (pathname === '/pack/plan' && request.method === 'POST') {
    // The pack holds what the next start keeps on its disk: the same pick as a start's.
    const plan = workspacePackPlanSchema.safeParse(await request.json().catch(() => null))
    if (!plan.success) return new Response('malformed files', { status: 400 })
    return Response.json({ cold: coldFiles(plan.data.files.map((file) => ({ ...file, mode: 0o644, kind: 'file' as const })), restoreBudgetMs(env.RESTORE_BUDGET_MS)).map((file) => file.path) })
  }
  if (pathname === '/pack/seal' && request.method === 'POST') {
    const seal = workspacePackSealSchema.safeParse(await request.json().catch(() => null))
    if (!seal.success) return new Response('malformed seal', { status: 400 })
    await agentObject().sealPack(seal.data.generation, seal.data.stale)
    return new Response(null, { status: 204 })
  }
  if (pathname === '/move' && request.method === 'POST') {
    const parsed = workspaceMoveSchema.safeParse(await request.json().catch(() => null))
    if (!parsed.success) return new Response('malformed moves', { status: 400 })
    // A path too long for an R2 key is not moved to: the container keeps the file as one the store refused.
    const versions = await agentObject().moveSaved(parsed.data.moves.filter((move) => workspace.fits(move.to)))
    let next = 0
    return Response.json({ moved: parsed.data.moves.map((move) => (workspace.fits(move.to) ? { version: versions[next++] } : { refused: true })) })
  }
  const saved = SAVED.exec(pathname)
  const key = saved && decodedPath(saved[2])
  if (!saved || !isSavedKey(key)) return new Response(null, { status: 404 })
  const held = saved[1] === 'held'
  if (request.method === 'GET' && !held) {
    // A file left in R2 is read in pieces, each a range with both ends.
    const range = BYTE_RANGE.exec(request.headers.get('range') ?? '')
    const object = await workspace.bytes(key, range ? { offset: Number(range[1]), length: Number(range[2]) - Number(range[1]) + 1 } : undefined)
    return object ? new Response(object.body, { status: range ? 206 : 200 }) : new Response(null, { status: 404 })
  }
  if (request.method !== 'PUT') return new Response(null, { status: 404 })
  if (!workspace.fits(key)) return new Response('the path is too long to save', { status: 400 })
  const header = (name: string) => request.headers.get(name) ?? ''
  if (held && header('x-removed')) {
    await agentObject().holdChange({ key, version: null, staged: null })
    return new Response(null, { status: 204 })
  }
  // The container names the version it restored or last saved at the path. R2 holding another one
  // means the start restored an old copy, which this save now replaces: reported, as nothing else
  // compares the restored workspace with R2.
  const expected = held ? '' : header('x-expected-version')
  if (expected) {
    const found = await workspace.versionAt(key)
    if (found !== expected) await agentObject().reportStaleSave(key, expected, found)
  }
  // A held entry is staged, then put in place by a pending job once the container has exited.
  const store = (file: WorkspaceFile, body: ReadableStream<Uint8Array> | null) => (held ? workspace.stage(file, body) : workspace.save(file, body))
  // `stored`: the staged object of a held entry, or else the version R2 gave the saved one.
  const answer = async (stored: string): Promise<Response> => {
    if (!held) return new Response(null, { status: 204, headers: { 'x-version': stored } })
    await agentObject().holdChange({ key, version: null, staged: stored })
    return new Response(null, { status: 204 })
  }
  const folder = key.endsWith('/')
  const path = folder ? key.slice(0, -1) : key
  const link = request.headers.get('x-link')
  if (link !== null) {
    const target = decodedPath(link)
    if (folder || !target || target.includes('\0')) return new Response('malformed link', { status: 400 })
    return answer(await store({ path, size: 0, mode: 0o777, kind: 'symlink', target }, null))
  }
  if (!/^[0-7]{1,4}$/.test(header('x-mode'))) return new Response('x-mode required', { status: 400 })
  const mode = parseInt(header('x-mode'), 8)
  const mtimeMs = Number(header('x-mtime')) || undefined
  if (folder) return answer(await store({ path, size: 0, mode, mtimeMs, kind: 'dir' }, null))
  if (!/^\d+$/.test(header('x-content-length'))) return new Response('x-content-length required', { status: 400 })
  let stored: string
  try {
    // R2 keeps the bytes only if they are as many as the container found: the file can change
    // between its look and this upload. A refused upload leaves any stored copy as it was. Any
    // upload R2 did not keep is answered the same way: the container looks at the file again to
    // tell one that changed from a store that failed.
    stored = await store({ path, size: Number(header('x-content-length')), mode, mtimeMs, kind: 'file' }, request.body)
  } catch (error) {
    console.warn(`[workspace] refused upload of ${path} for ${objectId.slice(0, 12)}:`, error)
    return new Response('the file changed since it was looked at', { status: 409 })
  }
  return answer(stored)
}

/** A URL-encoded path, decoded; null when it is malformed. */
function decodedPath(encoded: string): string | null {
  try {
    return decodeURIComponent(encoded)
  } catch {
    return null
  }
}

/** The container's calls to the host (proxy, host tools, bootstrap): the API, in the Worker. */
async function serveHostRequest(request: Request, env: Env): Promise<Response> {
  if (needsLiveConnections(new URL(request.url).pathname, request.method)) return serveInTaskManager(request, env)
  const app = await import('../boot')
  await app.boot(env)
  return app.serveContainerRequest(request, env)
}

/** A container's call to one of this deploy's hosts (AgentContainerOutbound, in the Worker). */
export function serveContainerCall(request: Request, env: Env, containerId: string): Promise<Response> {
  const { hostname } = new URL(request.url)
  if (hostname === HOST) return serveHostRequest(request, env)
  if (hostname === WORKSPACE) return serveWorkspaceRequest(request, env, containerId)
  return Promise.resolve(new Response(null, { status: 404 }))
}

/** A WebSocket the container answered, bridged to a new one for the caller, as a Response can carry only one this request owns. */
export function bridgeWebSocket(response: Response, containerSocket: WorkerWebSocket): Response {
  const pair = new WebSocketPair()
  const [client, server] = [pair[0], pair[1]]
  containerSocket.accept()
  server.accept()
  const forward = (from: WorkerWebSocket, to: WorkerWebSocket) => {
    // A binary message can arrive as a Blob, which send() would turn into the text "[object Blob]".
    // Its bytes are read in order, so a later message never overtakes it.
    let sending: Promise<void> = Promise.resolve()
    from.addEventListener('message', (event) => {
      const data = event.data as string | ArrayBuffer | Blob
      sending = sending.then(async () => {
        to.send(data instanceof Blob ? await data.arrayBuffer() : data)
      }).catch(() => {
        from.close(1011, 'the other side of the socket is gone')
      })
    })
    // 1005 and 1006 are reserved: they cannot be sent in a close frame.
    from.addEventListener('close', (event) => to.close(event.code === 1005 || event.code === 1006 ? 1000 : event.code, event.reason))
    from.addEventListener('error', () => to.close(1011, 'socket error'))
  }
  forward(server, containerSocket)
  forward(containerSocket, server)
  return new Response(null, { status: response.status, headers: response.headers, webSocket: client } as ResponseInit)
}

export class AgentDurableObject extends DurableObject<Env> {
  // Set while this object watches its running container, so it hears the container exit.
  private watching: Promise<void> | undefined
  private starting: Promise<void> | undefined
  // From the moment a stop begins until the container has exited: a request reaching the exiting
  // container would get errors, not an asleep answer.
  private stopping: Promise<void> | undefined
  // Cached once the container reports a launched agent; cleared when it stops.
  private launched = false
  private saving: Promise<boolean> | undefined
  // A save asked for while one runs: the running one may have scanned before the newer writes.
  private saveQueued = false
  // Restoring on wake and changing the saved workspace take turns, so a change can't land after a restore read the list.
  private storeLock: Promise<unknown> = Promise.resolve()
  private readonly workspace: SavedWorkspace
  // True once this instance ran the pending jobs with no container up, and none started since. A
  // new instance starts with false: it may not have seen the last exit.
  private jobsDone = false
  // Set once this instance made the jobs table, which it makes on first use.
  private jobsTable = false
  /** True once this object has run the agent's actor: from then on it may hold live state in memory. */
  private actorBooted = false
  // An actor's cached container status starts as stopped, but the container outlives the actor
  // and the object: each actor reads it once, so the read is remembered for the actor that made it.
  private statusSynced: { actor: CloudflareAgentActorDO; done: Promise<void> } | undefined
  /** Idle checks that failed in a row: the next one waits longer, and only the first is reported. */
  private idleCheckFailures = 0
  /** When this instance last set the object's alarm for; null when it set none, or it went off. */
  private idleCheckAt: number | null = null

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, nearStorage(env))
    this.workspace = new SavedWorkspace(env.WORKSPACES, ctx.id.toString())
    if (ctx.id.name && ctx.storage.kv.get(AGENT_NAME_KEY) !== ctx.id.name) ctx.storage.kv.put(AGENT_NAME_KEY, ctx.id.name)
    // The container outlives this object's memory: a restarted object routes its calls and watches it again.
    if (ctx.container?.running) void ctx.blockConcurrencyWhile(() => this.adoptContainer())
  }

  // Only startAgent may start the container: anything else reaching a stopped one would start it
  // with no env, no restore and no agent. Until the agent is up it reads as asleep.
  async fetch(request: Request): Promise<Response> {
    if (!(await this.agentRunning())) return new Response(null, { status: 503, headers: { [ASLEEP_HEADER]: '1' } })
    return this.containerFetch(request, CONTAINER_INTERNAL_PORT)
  }

  /** The agent's idle check, when this object's alarm goes off: the actor's idle alarm sleeps it, or waits again. */
  async checkIdle(): Promise<void> {
    const slug = this.agentSlug()
    try {
      await runAsAgentObject(slug, this, async () => {
        const app = await import('../boot')
        await app.boot(this.env)
        const actor = app.ownAgentActor(slug, this)
        await this.syncStatus(actor)
        return actor.checkIdle()
      })
      this.idleCheckFailures = 0
    } catch (error) {
      const wait = Math.min(FIRST_IDLE_CHECK_MS * 2 ** this.idleCheckFailures, IDLE_CHECK_RETRY_MAX_MS)
      console.error(`[AgentDurableObject ${slug}] the idle check failed; trying again in ${wait / 1000} s:`, error)
      if (this.idleCheckFailures++ === 0) captureException(error, { tags: { component: 'agent-object', operation: 'idle-check' }, extra: { agent: slug } })
      if (await this.agentRunning()) this.scheduleIdleCheck(Date.now() + wait)
    }
  }

  /**
   * Sets the idle check for `at`, unless one is set already at or before it: an early check finds
   * the agent busy or recently active and sets the next. So the alarm is written about once per
   * auto-sleep window, not at every mark of the agent's activity.
   */
  scheduleIdleCheckBy(at: number): void {
    if (this.idleCheckAt !== null && this.idleCheckAt <= at) return
    this.scheduleIdleCheck(at)
  }

  // The object's one alarm: it outlives the isolate.
  private scheduleIdleCheck(at: number): void {
    this.idleCheckAt = at
    this.ctx.storage.setAlarm(at).catch((error: unknown) => {
      console.error(`[AgentDurableObject ${this.agentName()}] scheduling the idle check failed:`, error)
      captureException(error, { tags: { component: 'agent-object', operation: 'schedule-idle-check' }, extra: { agent: this.agentName() } })
    })
  }

  async cancelIdleCheck(): Promise<void> {
    this.idleCheckAt = null
    await this.ctx.storage.deleteAlarm()
  }

  async alarm(): Promise<void> {
    this.idleCheckAt = null
    await this.checkIdle()
  }

  /** One op on this agent's actor, for the rest of the org (CloudflareAgentActor). */
  actorCall(path: string, args: unknown[], callerVersion?: string, actingUserId?: string): Promise<ActorOutcome | Restarting | Checked<ActorOutcome>> {
    // An isolate's first call here carries its version, so the check costs no call of its own.
    if (callerVersion !== undefined) return checkedCall(this.ctx, this.env.VERSION, callerVersion, () => this.runActorCall(path, args, actingUserId), this.mayRestart)
    return this.runActorCall(path, args, actingUserId)
  }

  private runActorCall(path: string, args: unknown[], actingUserId?: string): Promise<ActorOutcome> {
    const slug = this.agentSlug()
    if (path === 'listing' && this.asleepAndNotBooted()) {
      return this.sleepingListing(slug).then((value) => ({ value }), (error: unknown) => {
        console.error(`[AgentDurableObject ${slug}] listing the sleeping agent without its actor failed:`, error)
        return this.bootedCall(slug, path, args, actingUserId)
      })
    }
    return this.bootedCall(slug, path, args, actingUserId)
  }

  private bootedCall(slug: string, path: string, args: unknown[], actingUserId?: string): Promise<ActorOutcome> {
    this.actorBooted = true
    return runAsAgentObject(slug, this, async () => {
      const app = await import('../boot')
      await app.boot(this.env)
      const actor = app.ownAgentActor(slug, this)
      await this.syncStatus(actor)
      return runActorOp(actor, path, args, actingUserId)
    })
  }

  /**
   * No container, none starting or stopping, and this object has not run the agent's actor: then
   * nothing about the agent is live, and nothing is held in memory that its listing would show.
   */
  private asleepAndNotBooted(): boolean {
    return !this.actorBooted && !this.ctx.container?.running && !this.starting && !this.stopping
  }

  /**
   * What the agent list shows about a sleeping agent, without booting SuperAgent in this object:
   * the reads the actor's `listing()` makes (its session index and its artifacts), on the saved
   * workspace. The list asks every agent at once, and booting the whole app in each sleeping
   * agent's object to answer it was most of what the list cost.
   */
  private async sleepingListing(slug: string): Promise<AgentListing> {
    const [{ scanArtifactsIn }, { summarizeSessions }, { createObjectSessionIndexStorage }, { createCloudflareFileOps }] = await Promise.all([
      import('@shared/lib/services/artifact-scan'),
      import('@shared/lib/agent-actor/session-summary'),
      import('../lib/object-session-index-storage'),
      import('../cloudflare-file-ops'),
    ])
    const onThisObject = async <R>(run: (agent: AgentCalls) => R | Promise<R>): Promise<R> => run(this)
    const files = createCloudflareFileOps(async () => null, sleepingStoreOn(onThisObject))
    const [entries, artifacts] = await Promise.all([
      createObjectSessionIndexStorage(() => this.sessionIndexSql()).list(),
      scanArtifactsIn(files, { includeWidgets: true, agentSlug: slug }),
    ])
    return { live: ASLEEP_LIVE, sessions: summarizeSessions(entries), artifacts, refreshingWidgets: [] }
  }

  /** This object's SQLite, where the agent's session index is kept (object-session-index-storage.ts). */
  sessionIndexSql(): SqlStorage {
    return this.ctx.storage.sql
  }

  private syncStatus(actor: CloudflareAgentActorDO): Promise<void> {
    // Reads now whether the container runs: it outlives the object's memory, and its exits are not polled.
    if (this.statusSynced?.actor === actor) return this.statusSynced.done
    const done: Promise<void> = actor.state.runtime().syncAgentStatus().then(() => {}).catch((error: unknown) => {
      if (this.statusSynced?.done === done) this.statusSynced = undefined
      console.error(`[AgentDurableObject ${actor.slug}] syncing the container status failed:`, error)
      captureException(error, { tags: { component: 'agent-object', operation: 'sync-status' }, extra: { agent: actor.slug } })
    })
    this.statusSynced = { actor, done }
    return done
  }

  private onContainerExit(outcome: string): void {
    this.launched = false
    console.log(`[AgentDurableObject ${this.agentName()}] container exited (${outcome})`)
    this.settlePack(outcome === 'code 0')
    // The actor's cached status still says running. An object that ran the actor reads it again
    // now, so an agent whose container went away by itself does not go on showing as running.
    this.statusSynced = undefined
    if (this.actorBooted) void this.syncStatusNow()
    // The files show what the container held as soon as it is gone, not only at the next start.
    void this.settlePendingJobs().catch((error: unknown) => {
      console.error(`[AgentDurableObject ${this.agentName()}] running the pending jobs failed:`, error)
    })
  }

  private async syncStatusNow(): Promise<void> {
    const slug = this.agentSlug()
    try {
      await runAsAgentObject(slug, this, async () => {
        const app = await import('../boot')
        await app.boot(this.env)
        await this.syncStatus(app.ownAgentActor(slug, this))
      })
    } catch (error) {
      console.error(`[AgentDurableObject ${slug}] reading the status after the container exited failed:`, error)
    }
  }

  checkVersion(callerVersion: string): boolean {
    return restartIfOlder(this.ctx, this.env.VERSION, callerVersion, this.mayRestart)
  }

  // A running container may be in a session, which a restart would cut off from its host.
  private readonly mayRestart = (): boolean => !this.ctx.container?.running

  startAgent(envVars: Record<string, string>, resourceLevel?: string): Promise<void> {
    this.starting ??= this.bootAgent(envVars, resourceLevel).finally(() => {
      this.starting = undefined
    })
    return this.starting
  }

  private async bootAgent(envVars: Record<string, string>, resourceLevel?: string): Promise<void> {
    // A start that arrives during a stop runs after it, on a fresh container.
    if (this.stopping) await this.stopping
    if (await this.containerUp()) {
      const launched = await this.agentLaunched()
      if (launched) return
      // No answer is not "no agent": its agent may be running, with work not yet saved (agentUp).
      if (launched === null) throw new Error(`The container of agent ${this.agentName()} is up but does not answer, so no new one is started over it`)
      // Running without a launched agent: it was not started here, so it has neither the env nor the workspace.
      await this.destroy()
    }
    const catalog = deploymentCatalog(this.env.AGENT_RESOURCE_CATALOG, true)
    const level = catalog ? resolveResourceLevel(catalog, resourceLevel) : undefined
    const instance = level?.instance ?? (this.env.AGENT_INSTANCE_TYPE?.trim() || INSTANCE)
    await this.startContainer(envVars, instance)
    if (!(await this.withStore(() => this.restoreWorkspace()))) {
      // The pack failed part way: a fresh container copies the files one by one.
      await this.destroy()
      await this.containerExit()
      await this.startContainer(envVars, instance)
      await this.withStore(() => this.restoreWorkspace())
    }
    await this.containerFetch(new Request('http://container/launch', { method: 'POST' }), WORKSPACE_SERVER_PORT)
    await this.waitForPort(CONTAINER_INTERNAL_PORT)
    this.launched = true
    this.scheduleIdleCheck(Date.now() + FIRST_IDLE_CHECK_MS)
    console.log(`[AgentDurableObject ${this.agentName()}] agent launched`)
  }

  /** `discard`: the agent is being deleted, so its container goes without a save. */
  stopAgent(options: { discard?: boolean } = {}): Promise<void> {
    this.stopping ??= (options.discard ? this.discardContainer() : this.shutDown()).finally(() => {
      this.stopping = undefined
    })
    return this.stopping
  }

  private async shutDown(): Promise<void> {
    // The container's disk is the only copy of changes since the last save: it keeps running until one works.
    if (!(await this.saveWorkspace())) throw new Error(`Saving the workspace of agent ${this.agentName()} failed; the container keeps running`)
    this.launched = false
    await this.stop()
    // The exiting container still answers /state as launched, so wait until it is gone.
    await this.containerExit(STOP_WAIT_MS)
    await this.cancelIdleCheck()
  }

  private async discardContainer(): Promise<void> {
    this.launched = false
    if (await this.containerUp()) await this.destroy()
    await this.cancelIdleCheck()
  }

  // Settles when the watched container exits, or at once when none is watched; gives up after `waitMs`.
  private async containerExit(waitMs = EXIT_WAIT_MS): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined
    await Promise.race([this.watching, new Promise((resolve) => { timer = setTimeout(resolve, waitMs) })])
    clearTimeout(timer)
  }

  /** What the app sees as running: a container that is up and has launched the agent. A half-started or stopping one reads as stopped. */
  async agentRunning(): Promise<boolean> {
    // The container answers /state as launched once the agent's process exists, before its API listens.
    if (this.stopping || this.starting) return false
    return this.agentUp()
  }

  /** Positive evidence that no container process remains: none is up and none is starting. */
  async containerStopped(): Promise<boolean> {
    return !this.starting && !(await this.containerUp())
  }

  /** False when the save failed: the saved workspace is older than the container's. */
  saveWorkspace(): Promise<boolean> {
    if (this.saving) {
      this.saveQueued = true
      return this.saving
    }
    this.saving = (async () => {
      let saved: boolean
      do {
        this.saveQueued = false
        saved = await this.withStore(() => this.writeWorkspace())
      } while (this.saveQueued)
      return saved
    })().finally(() => {
      this.saving = undefined
    })
    return this.saving
  }

  async storedEntry(rel: string): Promise<StoredEntry | StoredEntry[] | null> {
    await this.settlePendingJobs()
    return this.workspace.entry(rel)
  }

  async storedRead(rel: string, range?: ByteRange): Promise<{ size: number; stream: ReadableStream<Uint8Array> } | null> {
    await this.settlePendingJobs()
    return this.workspace.read(rel, range)
  }

  /** A save of the container's found another version in R2 than the one the container had at the path. */
  reportStaleSave(key: string, expected: string, found: string | null): void {
    console.error(`[AgentDurableObject ${this.agentName()}] saving ${key} replaces version ${found ?? '(none)'} in R2, not the ${expected} this container restored or saved`)
    captureException(new Error('A save replaced a version in R2 that the container never had'), { tags: { component: 'agent-object', operation: 'stale-save' }, extra: { agent: this.agentName(), key, expected, found } })
  }

  /** False when the agent is running: the write has to go to its container. */
  storedWrite(rel: string, bytes: Uint8Array, mode?: number): Promise<boolean | StoredRefusal> {
    return refusedAs(this.storeChange(rel, () => this.workspace.write(rel, bytes, mode)))
  }

  /** As storedWrite, for a file too large to hold whole: its bytes stream into R2. False leaves the stream unread. */
  storedWriteStream(rel: string, body: ReadableStream<Uint8Array>, mode?: number): Promise<boolean | StoredRefusal> {
    return refusedAs(this.storeChange(rel, () => this.workspace.writeStream(rel, body, mode)))
  }

  /**
   * Adds bytes to the end of a file, or makes it, wherever the agent's files are now. While the agent
   * runs, the container's cf-workspace-server does one write at the end of the file, so the bytes
   * land whole next to what the agent's own process appends (a session's transcript). While it
   * sleeps, each append takes a turn of the saved workspace, so two made at the same time both land.
   */
  async appendToFile(rel: string, bytes: Uint8Array): Promise<'done' | StoredRefusal> {
    for (let attempt = 0; attempt < 3; attempt++) {
      if (await this.agentRunning()) {
        const request = new Request(`http://container/append?path=${encodeURIComponent(rel)}`, { method: 'POST', body: bytes as Uint8Array<ArrayBuffer> })
        const response = await this.containerFetch(request, WORKSPACE_SERVER_PORT)
        if (response.status === 409) return 'not-a-file'
        if (!response.ok) throw new Error(`Adding to ${rel} in the container of agent ${this.agentName()} failed: ${response.status} ${await response.text()}`)
        await response.body?.cancel()
        return 'done'
      }
      if (Array.isArray(await this.workspace.entry(rel))) return 'not-a-file'
      // False: the agent started meanwhile, so the bytes go to its container.
      const appended = await refusedAs(this.storeChange(rel, () => this.workspace.append(rel, bytes)))
      if (appended === true) return 'done'
      if (appended) return appended
    }
    throw new Error(`The container of agent ${this.agentName()} kept starting and stopping`)
  }

  /** Keeps an empty folder, unless something is already at the path or under it. False when the agent is running. */
  storedMkdir(rel: string): Promise<boolean | StoredRefusal> {
    return refusedAs(this.storeChange(rel, () => this.workspace.mkdir(rel)))
  }

  /** Removes a file, or a folder with everything under it. False when the agent is running. */
  storedRemove(rel: string): Promise<boolean> {
    return this.storeChange(rel, async () => this.removeAsJobs(await this.workspace.objectsAt(rel)))
  }

  /** Deletes the agent's saved workspace, after the agent is deleted. */
  purgeWorkspace(): Promise<void> {
    return this.withStore(async () => {
      if (await this.containerUp()) await this.destroy()
      this.launched = false
      // The agent is gone: what its actor still holds here (live sessions, parked reviews and waits) is let go.
      await evictObjectActor(this.agentSlug())
      await this.workspace.purge()
      this.ctx.storage.transactionSync(() => {
        // An agent created before path-keyed R2 storage still has its old index and held file bytes.
        for (const table of [JOBS_TABLE, 'workspace_file', 'workspace_meta', 'workspace_pending', 'workspace_held', 'workspace_cold']) {
          this.ctx.storage.sql.exec(`DROP TABLE IF EXISTS ${table}`)
        }
      })
      this.jobsTable = false
      // The purge removed the packs with everything else the agent saved.
      for (const key of [PACK_KEY, PACK_PENDING_KEY]) this.ctx.storage.kv.delete(key)
      const { dropObjectSessionIndex } = await import('../lib/object-session-index-storage')
      dropObjectSessionIndex(this.sessionIndexSql())
    })
  }

  private async agentUp(): Promise<boolean> {
    if (!(await this.containerUp())) return false
    const launched = await this.agentLaunched()
    if (launched) return true
    // Up with no agent and not starting: nothing will launch it, and it holds an instance slot.
    // A container that gave no answer is left alone: its agent may be running, with work not yet saved.
    if (launched === false && !this.starting) await this.destroy()
    return false
  }

  private async containerUp(): Promise<boolean> {
    return this.container.running
  }

  private get container(): Container {
    const container = this.ctx.container
    if (!container) throw new Error('AgentDurableObject has no container: its Worker config links none')
    return container
  }

  // From the deployment's container snapshot when it names one, and from the image when it names
  // none or the snapshot start fails: an agent must start either way.
  private async startContainer(env: Record<string, string>, instance: string): Promise<void> {
    const snapshot = this.containerSnapshot()
    if (snapshot) {
      try {
        await this.startFrom({ containerSnapshot: snapshot, entrypoint: snapshotStartCommand(WORKSPACE_SERVER) }, env, instance)
        console.log(`[AgentDurableObject ${this.agentName()}] container started from snapshot ${snapshot.name}`)
        return
      } catch (error) {
        await this.fallBackToImage(`starting from container snapshot ${snapshot.name} failed`, error, { snapshot: snapshot.name })
      }
    }
    await this.startFrom({ image: this.container.images.agent, entrypoint: WORKSPACE_SERVER }, env, instance)
  }

  private async startFrom(source: { image: string; entrypoint: string[] } | { containerSnapshot: ContainerSnapshot; entrypoint: string[] }, env: Record<string, string>, instance: string): Promise<void> {
    // Calls to the deploy's hosts are routed before each start, as the container may call them at once:
    // the routes of a container that was destroyed do not carry over to the next one.
    await this.routeContainerCalls()
    this.jobsDone = false
    this.container.start({ ...source, instance, enableInternet: true, env: { UV_THREADPOOL_SIZE: WORKSPACE_SERVER_THREADPOOL, ...env } })
    this.watchContainer()
    await this.container.setInactivityTimeout(await this.inactivityTimeout())
    await this.waitForPort(WORKSPACE_SERVER_PORT)
  }

  /** The deployment's container snapshot, or null when it names none. A value that is not a snapshot handle is a fallback too. */
  private containerSnapshot(): ContainerSnapshot | null {
    try {
      return containerSnapshotFrom(this.env.CONTAINER_SNAPSHOT)
    } catch (error) {
      this.reportFallback('the container snapshot is not usable', error, { location: 'not started' })
      return null
    }
  }

  /** Reports a snapshot start that failed, with where its container ran, and clears that container away so the image can start. */
  private async fallBackToImage(what: string, error: unknown, extra: Record<string, unknown>): Promise<void> {
    this.reportFallback(what, error, { ...extra, location: await this.containerLocation() })
    if (this.container.running) await this.destroy().catch(() => {})
    await this.containerExit()
  }

  private reportFallback(what: string, error: unknown, extra: Record<string, unknown>): void {
    console.error(`[AgentDurableObject ${this.agentName()}] ${what} (container location: ${String(extra.location)}); starting from the image:`, error)
    captureException(error, { tags: { component: 'agent-object', operation: 'snapshot-start-fallback' }, extra: { agent: this.agentName(), ...extra }, level: 'warning' })
  }

  /** Where Cloudflare placed the running container, or 'unknown' when there is none or it does not answer in time. */
  private async containerLocation(): Promise<string> {
    if (!this.container.running) return 'unknown'
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const asked = (async () => {
        const process = await this.container.exec(['sh', '-c', 'tr "\\0" "\\n" < /proc/1/environ | grep "^CLOUDFLARE_LOCATION="'], { stderr: 'ignore' })
        return new TextDecoder().decode((await process.output()).stdout).trim().split('=')[1]
      })()
      const late = new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), LOCATION_WAIT_MS)
      })
      return (await Promise.race([asked, late])) || 'unknown'
    } catch {
      return 'unknown'
    } finally {
      clearTimeout(timer)
    }
  }

  private async adoptContainer(): Promise<void> {
    await this.routeContainerCalls()
    await this.container.setInactivityTimeout(await this.inactivityTimeout())
    this.watchContainer()
  }

  private async routeContainerCalls(): Promise<void> {
    const outbound = this.ctx.exports.AgentContainerOutbound({ props: { containerId: this.ctx.id.toString() } })
    for (const host of [HOST, WORKSPACE]) await this.container.interceptOutboundHttp(host, outbound)
  }

  private watchContainer(): void {
    this.watching ??= this.container.monitor().then(
      () => this.onContainerExit('code 0'),
      (error: unknown) => this.onContainerExit(String(error)),
    ).finally(() => {
      this.watching = undefined
    })
  }

  // start() returns before the process listens: a port is ready once a request to it gets any answer.
  private async waitForPort(port: number): Promise<void> {
    const deadline = Date.now() + PORT_WAIT_MS
    for (;;) {
      if (!this.container.running) throw new Error(`The container of agent ${this.agentName()} exited while starting`)
      try {
        const response = await this.container.getTcpPort(port).fetch(new Request('http://container/'))
        await response.body?.cancel()
        return
      } catch (error) {
        if (Date.now() > deadline) throw new Error(`Port ${port} of agent ${this.agentName()}'s container did not open`, { cause: error })
        await new Promise((resolve) => setTimeout(resolve, PORT_POLL_MS))
      }
    }
  }

  private async containerFetch(request: Request, port: number): Promise<Response> {
    const response = await this.container.getTcpPort(port).fetch(new Request(request.url.replace('https:', 'http:'), request))
    const socket = (response as Response & { webSocket?: WorkerWebSocket | null }).webSocket
    return socket ? bridgeWebSocket(response, socket) : response
  }

  /** Asks the container to stop (SIGTERM); its cf-workspace-server saves the last changes, then exits. */
  private async stop(): Promise<void> {
    // An agent that never started has no container to signal, and Cloudflare throws on one that is not running.
    if (this.container.running) this.container.signal(15)
  }

  private async destroy(): Promise<void> {
    await this.container.destroy()
  }

  /** Whether the container launched the agent, as its cf-workspace-server answers; null when it gives no answer. */
  private async agentLaunched(): Promise<boolean | null> {
    if (this.launched) return true
    for (let attempt = 0; attempt < STATE_TRIES; attempt++) {
      if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, STATE_RETRY_MS))
      try {
        const response = await this.containerFetch(new Request('http://container/state'), WORKSPACE_SERVER_PORT)
        if (response.ok) return (this.launched = ((await response.json()) as { launched: boolean }).launched === true)
        await response.body?.cancel()
      } catch {
        // Asked again.
      }
    }
    return null
  }

  /** True when saved, or when there is nothing to save: no agent ran on this container's workspace. */
  private async writeWorkspace(): Promise<boolean> {
    // Only a workspace the agent ran on (restored, then launched) may replace the saved one.
    if (!(await this.agentUp())) return true
    try {
      // The container looks through its whole workspace and saves what differs from what it last saved.
      const save = await this.containerFetch(new Request('http://container/save', { method: 'POST' }), WORKSPACE_SERVER_PORT)
      if (!save.ok) throw new Error(`save returned ${save.status}: ${await save.text()}`)
      console.log(`[AgentDurableObject ${this.agentName()}] saved workspace: ${await save.text()}`)
      return true
    } catch (error) {
      console.error(`[AgentDurableObject ${this.agentName()}] workspace save failed; keeping the previous one:`, error)
      captureException(error, { tags: { component: 'agent-object', operation: 'save-workspace' }, extra: { agent: this.agentName() } })
      return false
    }
  }

  /** False when restoring from the pack failed part way: the container's workspace is then not usable. */
  private async restoreWorkspace(): Promise<boolean> {
    // The new container reads no file yet, so the jobs the last one left run first.
    await this.runJobs()
    // A seal this container did not make: its container's exit was never seen, and the files saved since are not in it.
    this.ctx.storage.kv.delete(PACK_PENDING_KEY)
    // A pack is taken once: from here this container may change the saved files, which the pack would not show.
    const pack = this.ctx.storage.kv.get<PackRecord>(PACK_KEY)
    if (pack) {
      this.ctx.storage.kv.delete(PACK_KEY)
      try {
        const files = (await inPool(pack.changed, (rel) => this.workspace.entriesAt(rel), 6)).flat()
        const cold = await this.coldAfterPack(pack, files)
        const response = await this.containerFetch(new Request('http://container/restore-pack', { method: 'POST', body: JSON.stringify({ generation: pack.generation, changed: pack.changed, files, cold }) }), WORKSPACE_SERVER_PORT)
        if (!response.ok) throw new Error(`restore-pack returned ${response.status}: ${await response.text()}`)
        const { summary, firstError } = (await response.json()) as { summary: string; firstError?: string }
        console.log(`[AgentDurableObject ${this.agentName()}] restored from pack ${pack.generation}: ${summary}`)
        if (firstError) {
          captureException(new Error(`unpacking pack ${pack.generation} failed once, the retry worked: ${firstError}`), {
            tags: { component: 'agent-object', operation: 'restore-pack-retry' }, extra: { agent: this.agentName() }, level: 'warning',
          })
        }
        return true
      } catch (error) {
        console.error(`[AgentDurableObject ${this.agentName()}] restoring from pack ${pack.generation} failed; copying the files one by one:`, error)
        captureException(error, { tags: { component: 'agent-object', operation: 'restore-pack' }, extra: { agent: this.agentName() } })
        return false
      } finally {
        // The restore has read the pack, or failed and copies the files one by one: no start reads it again.
        this.dropOldPacks()
      }
    }
    await this.restoreFileByFile()
    return true
  }

  /**
   * The files a start from `pack` leaves in R2, picked as for a start file by file (coldFiles): the
   * pack's files with the entries changed since in their place.
   */
  private async coldAfterPack(pack: PackRecord, changedFiles: WorkspaceFile[]): Promise<string[]> {
    const object = await this.workspace.packBytes(`${pack.generation}.json`)
    if (!object) throw new Error(`The manifest of pack ${pack.generation} is missing`)
    const { entries } = workspacePackManifestSchema.parse(await new Response(object.body).json())
    const changed = (path: string) => pack.changed.some((rel) => path === rel || path.startsWith(`${rel}/`))
    const kept = entries.flatMap((entry) => (entry.kind === 'file' && !changed(entry.path)
      ? [{ path: entry.path, size: entry.size, mode: entry.mode ?? 0o644, kind: 'file' as const }]
      : []))
    return coldFiles([...kept, ...changedFiles], restoreBudgetMs(this.env.RESTORE_BUDGET_MS)).map((file) => file.path)
  }

  private async restoreFileByFile(): Promise<void> {
    // The container lists the saved files: this object waits on only 6 R2 requests at a time (a
    // Cloudflare limit), while the container's run side by side.
    const listing = await this.containerFetch(new Request('http://container/list', { method: 'POST' }), WORKSPACE_SERVER_PORT)
    if (!listing.ok) throw new Error(`Workspace listing failed: ${await listing.text()}`)
    const files = await this.workspace.list((await listing.json()) as ListedObject[])
    if (files.length === 0) return
    // The files the container will keep only in R2, and read there when the agent uses them.
    const cold = coldFiles(files, restoreBudgetMs(this.env.RESTORE_BUDGET_MS))
    const response = await this.containerFetch(new Request('http://container/restore', { method: 'POST', body: JSON.stringify({ files, cold: cold.map((file) => file.path) }) }), WORKSPACE_SERVER_PORT)
    if (!response.ok) throw new Error(`Workspace restore failed: ${await response.text()}`)
  }

  /** Changes the saved files at `rel` while the agent sleeps; false when it is running. */
  private async storeChange(rel: string, change: () => Promise<void>): Promise<boolean> {
    for (;;) {
      if (this.stopping) await this.stopping
      if (this.starting) await this.starting.catch(() => {})
      const outcome = await this.withStore(async () => {
        if (this.starting || this.stopping) return 'retry'
        if (await this.agentRunning()) return 'running'
        // A container that is up but does not answer may still save, and its jobs have not run.
        if (this.ctx.container?.running) throw new Error(`The container of agent ${this.agentName()} is up but does not answer, so its saved files are not changed`)
        // First the jobs the last container left: run later, they would undo this change.
        await this.finishJobs()
        // Before the change: one that fails part way may still have changed the saved files.
        this.packChanged(rel)
        await change()
        return 'done'
      })
      if (outcome !== 'retry') return outcome === 'done'
    }
  }

  /**
   * The pack the container stored as it stops (container/workspace-pack.mjs): it becomes the
   * current one only once the container has exited cleanly (settlePack). `stale`: files whose
   * version the store gives only after the exit, which the next start reads from the store.
   */
  async sealPack(generation: string, stale: string[]): Promise<void> {
    this.refuseWithoutContainer()
    this.ctx.storage.kv.put(PACK_PENDING_KEY, { generation, changed: stale } satisfies PackRecord)
  }

  /**
   * On the container's exit: after a clean one, the pack it stored is the next start's. Any other
   * exit leaves no pack: what that container saved after its pack (if any) would not be in it.
   * On every exit, every other pack is removed: the one its start took, and any a failed stop left
   * unsealed. Only the exiting container writes packs, and no start is reading one meanwhile.
   */
  private settlePack(clean: boolean): void {
    const pending = this.ctx.storage.kv.get<PackRecord>(PACK_PENDING_KEY)
    if (pending) {
      this.ctx.storage.kv.delete(PACK_PENDING_KEY)
      if (clean) this.ctx.storage.kv.put(PACK_KEY, pending)
    }
    this.dropOldPacks()
  }

  /** Removes every pack in R2 but the current one. */
  private dropOldPacks(): void {
    const current = this.ctx.storage.kv.get<PackRecord>(PACK_KEY)?.generation ?? null
    void this.workspace.dropPacksExcept(current).catch((error: unknown) => console.error(`[AgentDurableObject ${this.agentName()}] removing old packs failed:`, error))
  }

  /** A change of the saved files at `rel` while the agent sleeps: the next start reads it from the store, not the pack. */
  private packChanged(rel: string): void {
    const pack = this.ctx.storage.kv.get<PackRecord>(PACK_KEY)
    if (!pack || pack.changed.includes(rel)) return
    if (pack.changed.length >= PACK_CHANGED_MAX) {
      this.ctx.storage.kv.delete(PACK_KEY)
      return
    }
    this.ctx.storage.kv.put(PACK_KEY, { ...pack, changed: [...pack.changed, rel] })
  }

  /**
   * Moves saved files for the running container, each as a pending job: recorded, copied to its new
   * path, its old path removed, then cleared. A job cut short is completed by the next runJobs. A
   * source the container still reads (a cold file) stays until it has exited: once it is copied, its
   * job is left as the source's removal. Answers each file's version at its new path.
   */
  async moveSaved(moves: WorkspaceMove[]): Promise<Array<string | null>> {
    this.refuseWithoutContainer()
    const sql = this.jobs()
    return inPool(moves, async (move) => {
      const [{ id }] = sql.exec<{ id: number }>(`INSERT INTO ${JOBS_TABLE} (key, version, target, target_version) VALUES (?, ?, ?, ?) RETURNING id`, move.from, move.fromVersion, move.to, move.toVersion).toArray()
      const version = await this.workspace.copy(move)
      if (version !== null) {
        // The destination is confirmed. A retry now only has to remove the observed source.
        sql.exec(`UPDATE ${JOBS_TABLE} SET target = NULL, target_version = NULL WHERE id = ?`, id)
        if (move.keepSource) return version
        await this.workspace.runJob({ key: move.from, version: move.fromVersion, staged: null, target: null, targetVersion: null })
      }
      sql.exec(`DELETE FROM ${JOBS_TABLE} WHERE id = ?`, id)
      return version
    })
  }

  /** Removes saved entries for the running container (removeAsJobs). */
  async removeSaved(entries: Array<Pick<WorkspaceJob, 'key' | 'version'>>, afterExit = false): Promise<void> {
    this.refuseWithoutContainer()
    if (afterExit) {
      const sql = this.jobs()
      this.ctx.storage.transactionSync(() => {
        for (const { key, version } of entries) sql.exec(`INSERT INTO ${JOBS_TABLE} (key, version) VALUES (?, ?)`, key, version)
      })
      return
    }
    await this.removeAsJobs(entries)
  }

  /**
   * Removes saved entries as pending jobs: a removal that ends part way (R2 fails, or this object
   * is reset) is completed by the next runJobs. An entry with a version is removed there only while
   * R2 still holds that version, never a newer one stored at the key since; one without (a folder
   * the container made as a file's parent) is not removed there.
   */
  private async removeAsJobs(entries: Array<Pick<WorkspaceJob, 'key' | 'version'>>): Promise<void> {
    const sql = this.jobs()
    const [first, last] = this.ctx.storage.transactionSync(() => {
      const before = this.lastJob(sql)
      for (const entry of entries) if (entry.version !== null) sql.exec(`INSERT INTO ${JOBS_TABLE} (key, version) VALUES (?, ?)`, entry.key, entry.version)
      return [before, this.lastJob(sql)]
    })
    try {
      await this.workspace.removeEntries(entries)
    } catch (error) {
      // The rows left are run again before the next change of the saved files.
      if (last > first) this.jobsDone = false
      throw error
    }
    if (last > first) sql.exec(`DELETE FROM ${JOBS_TABLE} WHERE id > ? AND id <= ?`, first, last)
  }

  /**
   * Only a running container records jobs. One that is gone may still have a request on its way,
   * and its jobs may have run already: a job recorded now would undo a write made since.
   */
  private refuseWithoutContainer(): void {
    if (!this.ctx.container?.running) throw new Error(`The container of agent ${this.agentName()} is not running, so it changes no saved file`)
  }

  private lastJob(sql: SqlStorage): number {
    return Number(sql.exec<{ id: number | null }>(`SELECT MAX(id) AS id FROM ${JOBS_TABLE}`).toArray()[0]?.id ?? 0)
  }

  /**
   * A change the running container saved at the path of a cold file: a pending job that waits
   * until no container is up. It replaces the jobs held before it at that path, which it makes
   * pointless: a file changed every few seconds leaves one staged copy, not one per change.
   */
  async holdChange(job: Pick<WorkspaceJob, 'key' | 'version' | 'staged'>): Promise<void> {
    this.refuseWithoutContainer()
    const sql = this.jobs()
    const replaced = this.ctx.storage.transactionSync(() => {
      const earlier = sql.exec<{ staged: string | null }>(`SELECT staged FROM ${JOBS_TABLE} WHERE key = ?`, job.key).toArray()
      sql.exec(`DELETE FROM ${JOBS_TABLE} WHERE key = ?`, job.key)
      sql.exec(`INSERT INTO ${JOBS_TABLE} (key, version, staged) VALUES (?, ?, ?)`, job.key, job.version, job.staged)
      return earlier.flatMap(({ staged }) => (staged === null ? [] : [staged]))
    })
    // Left behind, a staged copy only takes room until the agent is purged.
    if (replaced.length > 0) await this.workspace.dropStaged(replaced).catch((error: unknown) => console.error(`[AgentDurableObject ${this.agentName()}] dropping replaced staged copies failed:`, error))
  }

  /**
   * In a turn of the store: runs the pending jobs (runJobs), unless this instance has since the last
   * container started. Only once no container is up: until then it reads its cold files' objects.
   */
  private async finishJobs(): Promise<void> {
    if (this.jobsDone || this.ctx.container?.running) return
    await this.runJobs()
    // A container that started meanwhile may leave jobs again.
    this.jobsDone = !this.ctx.container?.running
  }

  /** On exit and before a sleeping read: share the store lock with replay and sleeping writes. */
  private settlePendingJobs(): Promise<void> {
    if (this.jobsDone || this.ctx.container?.running) return Promise.resolve()
    return this.withStore(() => this.finishJobs())
  }

  /** Runs the pending jobs in the order they were made, each removed once done. For when no container reads the saved files. */
  private async runJobs(): Promise<void> {
    const sql = this.jobs()
    type Row = { id: number; key: string; version: string | null; staged: string | null; target: string | null; target_version: string | null }
    for (const { id, key, version, staged, target, target_version } of sql.exec<Row>(`SELECT id, key, version, staged, target, target_version FROM ${JOBS_TABLE} ORDER BY id`).toArray()) {
      await this.workspace.runJob({ key, version, staged, target, targetVersion: target_version })
      sql.exec(`DELETE FROM ${JOBS_TABLE} WHERE id = ?`, id)
    }
  }

  private jobs(): SqlStorage {
    const sql = this.ctx.storage.sql
    if (!this.jobsTable) sql.exec(JOBS_SCHEMA)
    this.jobsTable = true
    return sql
  }

  private withStore<T>(work: () => Promise<T>): Promise<T> {
    const turn = this.storeLock.then(work, work)
    this.storeLock = turn.catch(() => {})
    return turn
  }

  /**
   * The agent this object runs. A call by id (idFromString: the container's calls) carries no name,
   * so the name the object was first reached by is kept. Without it the object refuses rather than
   * act as some other agent.
   */
  private agentSlug(): string {
    const name = this.ctx.id.name ?? this.ctx.storage.kv.get<string>(AGENT_NAME_KEY)
    if (!name) throw new Error(`Agent object ${this.ctx.id.toString().slice(0, 12)} was reached by id before it was ever reached by its agent's name`)
    return name
  }

  /** For logs only: the agent, or the object's id when no name is known. */
  private async inactivityTimeout(): Promise<number> {
    const app = await import('../boot')
    await app.boot(this.env)
    return inactivityTimeoutMs(await app.autoSleepTimeoutMs())
  }

  private agentName(): string {
    return this.ctx.id.name ?? this.ctx.storage?.kv.get<string>(AGENT_NAME_KEY) ?? this.ctx.id.toString().slice(0, 8)
  }
}

/** A change the saved workspace refused, as its code (StoredRefusal); any other failure is thrown on. */
async function refusedAs(change: Promise<boolean>): Promise<boolean | StoredRefusal> {
  try {
    return await change
  } catch (error) {
    if (error instanceof WorkspaceFileError && (error.code === 'not-a-file' || error.code === 'not-a-directory')) return error.code
    throw error
  }
}
