// What the cf-workspace-server serves in the agent's Cloudflare Container: it restores and saves
// /workspace, launches the agent, and adds to the end of a file for the agent's actor. The
// container's disk is empty on every start, so AgentDurableObject (src/cf/objects/cloudflare-agent.ts)
// restores /workspace through here, then launches the agent. Files live in R2, one object per
// file at its path, reached at the store (http://workspace.internal, served in the Worker).
// cf-workspace-server.mjs runs this in the container; nothing here starts by itself, so a test can run it
// on a folder and a store of its own.
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { Readable } from 'node:stream'
import { inPool, inQueue, scan, seen, seenFolder, seenLink, unchanged, watchTree } from './workspace-scan.mjs'
import { coldFiles, restoreEntries } from './workspace-restore.mjs'
import { PACK_STALL_MS, packDownload, packManifest, packStream, unpack } from './workspace-pack.mjs'

// Top-level folders that are rebuilt, not kept.
const EXCLUDED = new Set(['.bun-cache'])
// How many store requests a start runs at once, to list and to copy: each one mostly waits on R2.
const START_PARALLEL = 256
// Changes are saved in batches, this long after the first change of a batch.
const BATCH_MS = 2_000
// A batch that failed is tried again after a wait that doubles up to this.
const RETRY_MAX_MS = 60_000
// A folder that cannot be watched is scanned this often instead.
const POLL_MS = 30_000
// On a stop: how long the agent gets to exit before it is killed, and how long the last save may take.
const AGENT_EXIT_MS = 10_000
const LAST_SAVE_MS = 5 * 60_000
const LAST_SAVE_TRIES = 3
// A pack that fails to unpack is read once more in the same container: unpacking it again writes over what the try before left.
const MAX_PACK_RETRIES = 1

const end = (res, status, text) => res.writeHead(status, { 'content-type': 'text/plain' }).end(text)
const json = (res, value) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(value))
const readJson = async (req) => JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString('utf8'))
// The store removes at most this many entries in one request, as R2 does.
const REMOVE_BATCH = 1000
const urlPath = (rel) => rel.split('/').map(encodeURIComponent).join('/')
// Errors of reading a file that the look found and that has gone or changed kind since.
const GONE_CODES = new Set(['ENOENT', 'ENOTDIR', 'EISDIR'])
const parent = (rel) => rel.slice(0, Math.max(rel.lastIndexOf('/'), 0))

/**
 * `workspace` is the folder restored and saved, `store` the origin its files go to.
 * `launch` starts the agent and returns its process, and `exit` ends this one. A test passes its
 * own `fetch` as the store and a short `batchMs`. `mountCold` shows files in the workspace without
 * copying them (cold-files.mjs).
 */
export function createWorkspaceService({ workspace: WORKSPACE, store: STORE, launch, exit, mountCold, fetch = globalThis.fetch, batchMs = BATCH_MS, packStallMs = PACK_STALL_MS }) {
  let agent = null
  // Set once the container is told to stop: the agent's exit then waits for the last changes to be saved.
  let stopping = false
  let flushChanges = async () => {}
  let saveAll = async () => ({ stored: 0, removed: 0 })
  let stopWatching = () => {}
  // path -> what the store holds there, as this container restored or last saved it
  // (workspace-scan.mjs seen*), with the `version` of its object when the store said it.
  const saved = new Map()
  // Paths of the files this start left in the store. The mount reads each one's object there for
  // as long as the container runs, also after the agent moves or replaces the file, so the object
  // stays as it is: a change at such a path is held beside it, until the container is gone.
  const cold = new Set()
  let coldMounted = false
  // path -> an entry the store cannot hold (a path longer than an R2 key), as the look found it:
  // it is not sent again while it stays so.
  const refused = new Map()
  // Store key -> a saved entry that is in the way of one to store (a file where a folder is now,
  // what was under a folder that is a file now), with `by`, the path of the entry that replaces it.
  // It leaves the store only once that entry is stored: until then the store keeps the previous copy.
  const replaced = new Map()

  // A folder above a saved entry is a saved entry too, so that what was under a path is found from the path's own entry.
  function remember(rel, entry) {
    saved.set(rel, entry)
    for (let above = parent(rel); above && saved.get(above)?.kind !== 'dir'; above = parent(above)) saved.set(above, seenFolder(null))
  }

  // The entries that can be written where their path says: inside the workspace, and not under a
  // saved link (writing there would go through the link, possibly out of the workspace). The store's
  // keys come from this container's own saves, so anything else is left out with a message rather
  // than trusted. Returns the entries to restore and the paths left out.
  function confined(entries) {
    const links = new Set(entries.filter((entry) => entry.kind === 'symlink').map((entry) => entry.path))
    for (const [rel, known] of saved) if (known.kind === 'symlink') links.add(rel)
    const kept = []
    const skipped = []
    for (const entry of entries) {
      let why = insideWorkspace(entry.path) ? null : 'not a path inside the workspace'
      for (let above = why ? '' : parent(entry.path); above; above = parent(above)) {
        if (links.has(above)) {
          why = `under the saved link ${above}`
          break
        }
      }
      if (why) {
        console.error(`[workspace] left out the saved entry ${JSON.stringify(entry.path)}: ${why}`)
        skipped.push(entry.path)
      } else {
        kept.push(entry)
      }
    }
    return { kept, skipped }
  }

  // Returns the paths whose bytes the store does not have: those files are left out, so one lost file does not keep the agent from starting.
  // Entries whose path cannot be restored safely (confined) are left out and returned too.
  async function restore(all) {
    const { kept: entries, skipped } = confined(all)
    const missing = [...skipped]
    await inPool(entries, async (entry) => {
      const abs = insideWorkspace(entry.path)
      const kind = entry.kind ?? 'file'
      if (kind === 'dir') {
        await fs.promises.mkdir(abs, { recursive: true, mode: entry.mode })
        // A folder made earlier as a file's parent has the default mode, which mkdir leaves as it is.
        await fs.promises.chmod(abs, entry.mode)
        return remember(entry.path, { ...seenFolder(entry.mode), version: entry.version })
      }
      await fs.promises.mkdir(path.dirname(abs), { recursive: true })
      if (kind === 'symlink') {
        // A restore tried again finds the link it made the first time.
        await fs.promises.rm(abs, { force: true })
        await fs.promises.symlink(entry.target, abs)
        return remember(entry.path, { ...seenLink(entry.target), version: entry.version })
      }
      const response = await fetch(`${STORE}/files/${urlPath(entry.path)}`)
      if (response.status === 404) {
        await response.body?.cancel()
        missing.push(entry.path)
        return
      }
      if (!response.ok) throw new Error(`file ${entry.path}: ${response.status}`)
      const hash = createHash('sha256')
      await fs.promises.writeFile(abs, hashing(Readable.fromWeb(response.body), hash))
      await fs.promises.chmod(abs, entry.mode)
      // The time it was last changed, not the time of this restore: tools and the file list compare it.
      if (entry.mtimeMs) await fs.promises.utimes(abs, new Date(), new Date(entry.mtimeMs))
      remember(entry.path, { ...seen(await fs.promises.stat(abs)), version: entry.version, digest: hash.digest('hex') })
    }, START_PARALLEL)
    return missing
  }

  // Every saved entry with its metadata, as the store's pages hold them. A page holds a few hundred
  // entries, so past one page each folder is listed in requests of its own, many at once.
  async function listSaved() {
    const page = async (query) => {
      const response = await fetch(`${STORE}/list?${new URLSearchParams(query)}`)
      if (!response.ok) throw new Error(`listing the saved files: ${response.status} ${await response.text()}`)
      return response.json()
    }
    const first = await page({})
    if (!first.cursor) return first.objects
    const objects = []
    await inQueue([''], async (folder, add) => {
      let cursor
      do {
        const next = await page(cursor ? { folder, cursor } : { folder })
        objects.push(...next.objects)
        add(next.folders)
        cursor = next.cursor
      } while (cursor)
    }, START_PARALLEL)
    return objects
  }

  // Keep the full listing in the container, out of the Durable Object's limited heap.
  async function planRestore(budgetMs) {
    if (!Number.isFinite(budgetMs) || budgetMs < 0) throw new Error('Invalid restore budget')
    const { files, hidden } = restoreEntries(await listSaved())
    for (let i = 0; i < hidden.length; i += REMOVE_BATCH) await postRemovals(hidden.slice(i, i + REMOVE_BATCH))
    return { files, cold: coldFiles(files, budgetMs).map((file) => file.path) }
  }

  // Leaves these files in the store: they show in the workspace, and their bytes are read when used.
  // Each counts as saved the way it shows, so a save does not read it. A file's saved mode and time
  // are set only where the mount shows another: it shows one mode for every file, and times in whole
  // seconds. Setting them copies no bytes, but it makes the file's entry on the local disk, and a
  // change that then fails for lack of space leaves the bytes it had copied there.
  async function keepCold(all) {
    const { kept: entries } = confined(all)
    if (!coldMounted) await mountCold(entries)
    coldMounted = true
    await inPool(entries, async (entry) => {
      const abs = insideWorkspace(entry.path)
      const shown = await fs.promises.stat(abs)
      const otherMode = (shown.mode & 0o777) !== entry.mode
      const otherTime = !!entry.mtimeMs && Math.floor(shown.mtimeMs / 1000) !== Math.floor(entry.mtimeMs / 1000)
      if (otherMode) await fs.promises.chmod(abs, entry.mode)
      if (otherTime) await fs.promises.utimes(abs, new Date(), new Date(entry.mtimeMs))
      cold.add(entry.path)
      remember(entry.path, { ...seen(otherMode || otherTime ? await fs.promises.stat(abs) : shown), version: entry.version })
    })
  }

  async function fetchOk(url, what) {
    const response = await fetch(url)
    if (!response.ok) {
      await response.body?.cancel()
      throw new Error(`${what}: ${response.status}`)
    }
    return response
  }

  /**
   * Restores the workspace from the pack `generation` instead of file by file. `changed` names the
   * paths whose saved entries changed since the pack was made, and `files` are the saved entries at
   * and under them now: those come from the store, not from the pack. `cold` names the files the
   * agent's object leaves in the store (coldFiles), as for a restore file by file; any other file
   * the pack does not hold comes from the store.
   */
  async function restoreFromPack({ generation, changed, files, cold: coldPaths }) {
    const manifest = await (await fetchOk(`${STORE}/pack/${generation}.json`, 'reading the pack manifest')).json()
    const isChanged = (rel) => changed.some((p) => rel === p || rel.startsWith(`${p}/`))
    const named = new Set(coldPaths)
    const entries = manifest.entries.filter((entry) => !isChanged(entry.path))
    const unpacked = entries.filter((entry) => entry.packed && !named.has(entry.path))
    const leave = [...entries, ...files].filter((file) => (file.kind ?? 'file') === 'file' && named.has(file.path))
    const left = new Set(leave.map((file) => file.path))
    // The mount comes first: what is unpacked then lands on the local disk above it.
    if (leave.length) await keepCold(leave)
    const skip = [...changed, ...entries.filter((entry) => entry.packed && named.has(entry.path)).map((entry) => entry.path)]
    let firstError = null
    const onPartRetry = (message) => {
      firstError ??= message
      console.error(`[workspace] ${message}; downloading the part again`)
    }
    for (let retry = 0; retry <= MAX_PACK_RETRIES; retry++) {
      try {
        await unpack(packDownload(`${STORE}/pack/${generation}.tar.zst`, fetch, { onPartRetry }), WORKSPACE, skip, packStallMs)
        break
      } catch (error) {
        if (retry === MAX_PACK_RETRIES) throw error
        const message = error instanceof Error ? error.message : String(error)
        firstError ??= message
        console.error(`[workspace] unpacking pack ${generation} failed, trying again: ${message}`)
      }
    }
    await inPool(unpacked, async (entry) => {
      const version = entry.version ? { version: entry.version } : {}
      if (entry.kind === 'dir') return remember(entry.path, { ...seenFolder(entry.mode), ...version })
      if (entry.kind === 'symlink') return remember(entry.path, { ...seenLink(entry.target), ...version })
      remember(entry.path, { ...seen(await fs.promises.lstat(path.join(WORKSPACE, entry.path))), ...version })
    }, START_PARALLEL)
    const fromStore = [...files, ...entries.filter((entry) => !entry.packed)].filter((file) => !left.has(file.path))
    const missing = await restore(fromStore)
    return { unpacked: unpacked.length, fromStore: fromStore.length - missing.length, cold: leave.length, missing, firstError }
  }

  /**
   * After the last save of a stop: packs the files on the disk (packManifest), stores the pack and
   * its manifest, then tells the agent's object, which makes it the current pack once this
   * container has exited cleanly. Anything that fails leaves the next start on the slow way.
   */
  async function packAndSeal() {
    const generation = randomUUID()
    const { entries, stale } = packManifest(saved, cold, EXCLUDED)
    // The pack holds what the next start keeps on its disk, as the agent's object picks it (coldFiles)
    // from every saved file: the cold and stale ones take their part of the disk at a start too.
    const files = [...saved]
      .filter(([rel, entry]) => entry.kind === 'file' && !EXCLUDED.has(rel.split('/')[0]))
      .map(([rel, { size, mtimeMs }]) => ({ path: rel, size, mtimeMs }))
    const plan = await fetch(`${STORE}/pack/plan`, { method: 'POST', body: JSON.stringify({ files }) })
    if (!plan.ok) {
      await plan.body?.cancel()
      throw new Error(`planning the pack: ${plan.status}`)
    }
    const leave = new Set((await plan.json()).cold)
    for (const entry of entries) if (entry.kind === 'file' && leave.has(entry.path)) entry.packed = false
    const { stream, done } = packStream(WORKSPACE, entries.filter((entry) => entry.packed).map((entry) => entry.path))
    // tar can fail before the store answers the PUT: its error is read after the answer, below.
    done.catch(() => {})
    const stored = await fetch(`${STORE}/pack/${generation}.tar.zst`, { method: 'PUT', body: Readable.toWeb(stream), duplex: 'half' })
    await stored.body?.cancel()
    if (!stored.ok) throw new Error(`storing the pack: ${stored.status}`)
    await done
    const manifest = await fetch(`${STORE}/pack/${generation}.json`, { method: 'PUT', body: JSON.stringify({ entries }) })
    await manifest.body?.cancel()
    if (!manifest.ok) throw new Error(`storing the pack manifest: ${manifest.status}`)
    const sealed = await fetch(`${STORE}/pack/seal`, { method: 'POST', body: JSON.stringify({ generation, stale }) })
    await sealed.body?.cancel()
    if (!sealed.ok) throw new Error(`sealing the pack: ${sealed.status}`)
    console.log(`[cf-workspace-server] packed ${entries.length} entries as ${generation}`)
  }

  // A cold file's object is the one at its path: a folder there has a key of its own.
  const held = (rel, entry) => cold.has(rel) && entry.kind !== 'dir'
  const place = (rel, entry) => `${STORE}/${held(rel, entry) ? 'held' : 'files'}/${urlPath(rel)}${entry.kind === 'dir' ? '/' : ''}`
  const keyOf = (rel, entry) => (entry.kind === 'dir' ? `${rel}/` : rel)

  async function* hashing(stream, hash) {
    for await (const chunk of stream) {
      hash.update(chunk)
      yield chunk
    }
  }

  async function hashOf(rel, size) {
    const hash = createHash('sha256')
    if (size > 0) {
      for await (const chunk of fs.createReadStream(path.join(WORKSPACE, rel), { end: size - 1 })) hash.update(chunk)
    }
    return hash.digest('hex')
  }

  // Stores what a look found at `rel`. The version the store gave the entry (none for a held one);
  // 'changed' when the file is no longer as the look found it; 'refused' when the store cannot hold
  // the entry (a path longer than an R2 key). Fails when the store did not keep a file that is still
  // as the look found it.
  async function put(rel, entry) {
    const sent = createHash('sha256')
    let request = { headers: { 'x-mode': entry.mode?.toString(8) } }
    if (entry.kind === 'symlink') request = { headers: { 'x-link': encodeURIComponent(entry.target) } }
    if (entry.kind === 'file') {
      request.headers['x-mtime'] = String(Math.round(entry.mtimeMs))
      request.headers['x-content-length'] = String(entry.size)
      // Only the bytes the look found, streamed: a file that is added to meanwhile (a session's
      // transcript) is saved as it was, and whole with the next batch.
      if (entry.size > 0) {
        const stream = fs.createReadStream(path.join(WORKSPACE, rel), { end: entry.size - 1 })
        Object.assign(request, { body: Readable.toWeb(Readable.from(hashing(stream, sent))), duplex: 'half' })
      }
    }
    // The version this container restored or last saved here, so the store can tell when R2 holds another.
    const known = saved.get(rel)
    if (known?.version && known.kind === entry.kind) request.headers['x-expected-version'] = known.version
    const response = await fetch(place(rel, entry), { method: 'PUT', ...request })
    await response.body?.cancel()
    if (response.status === 409) {
      // The store answers this for every upload it did not keep. A file that is still as the look
      // found it did not change during the upload: the store failed.
      const now = await fs.promises.stat(path.join(WORKSPACE, rel)).catch(() => null)
      if (now?.isFile() && unchanged(entry, seen(now))) throw new Error(`saving ${rel}: the store did not keep it`)
      return 'changed'
    }
    if (response.status === 400) {
      console.error(`[cf-workspace-server] the store cannot hold ${rel}, so it is not saved`)
      return 'refused'
    }
    if (!response.ok) throw new Error(`saving ${rel}: ${response.status}`)
    const version = response.headers.get('x-version') ?? undefined
    if (entry.kind === 'file') {
      // R2 has accepted these bytes. Until the local checks pass, keep this version as the
      // previous copy: a retry can overwrite it, or remove it after a folder takes its place.
      saved.delete(rel)
      replaced.set(rel, { rel, entry: { ...entry, version }, by: rel })
      // The store checks only the length: a file rewritten during the upload can be stored with
      // bytes of both. Changed since the look, it is saved again. A rewrite of the same size inside
      // one tick of the file system's clock keeps every stat field, so the bytes are compared too.
      const now = await fs.promises.stat(path.join(WORKSPACE, rel)).catch(() => null)
      if (!now?.isFile() || !unchanged(entry, seen(now))) return 'changed'
      const digest = sent.digest('hex')
      if (entry.size > 0 && (await hashOf(rel, entry.size)) !== digest) return 'changed'
      return { version, digest }
    }
    return { version }
  }

  async function postRemovals(keys, afterExit = false) {
    const response = await fetch(`${STORE}/remove`, { method: 'POST', body: JSON.stringify({ entries: keys, afterExit }) })
    await response.body?.cancel()
    if (!response.ok) throw new Error(`removing saved files: ${response.status}`)
  }

  // Removes the version this container saw. A cold source stays until the container exits.
  async function remove(entries, afterExit = false) {
    if (afterExit) {
      // Record the whole group before any of its sources can disappear, including cold sources.
      const group = entries.map(([rel, entry]) => ({
        key: keyOf(rel, entry),
        version: held(rel, entry) ? undefined : entry.version,
      }))
      return postRemovals(group, true)
    }
    const keys = []
    await inPool(entries, async ([rel, entry]) => {
      if (!held(rel, entry)) return keys.push({ key: keyOf(rel, entry), version: entry.version })
      const response = await fetch(place(rel, entry), { method: 'PUT', headers: { 'x-removed': '1' } })
      await response.body?.cancel()
      if (!response.ok) throw new Error(`holding the removal of ${rel}: ${response.status}`)
    })
    for (let i = 0; i < keys.length; i += REMOVE_BATCH) {
      await postRemovals(keys.slice(i, i + REMOVE_BATCH))
    }
  }

  // A matching stat finds a possible rename. A rewrite can keep every one of those fields.
  const moveId = (entry) => `${entry.ino}:${entry.size}:${entry.mtimeMs}:${entry.mode}`
  function hasLeafAbove(rel, isLeaf) {
    for (let above = parent(rel); above; above = parent(above)) if (isLeaf(above)) return true
    return false
  }
  const hiddenOnRestore = (rel) => hasLeafAbove(rel, (above) => replaced.has(above))

  async function findMoves(stores, gone) {
    const left = new Map()
    for (const [rel, entry] of gone) if (entry.kind === 'file' && entry.version && !left.has(moveId(entry))) left.set(moveId(entry), rel)
    const candidates = []
    for (const [to, entry] of stores) {
      const from = entry.kind === 'file' ? left.get(moveId(entry)) : undefined
      // A path whose object the container reads (a cold file) is changed only once it has exited.
      // Under a replacing folder the normal PUT copies the file first. Its source can leave
      // only after the old leaf above that copy has been removed (saveBatch).
      if (from === undefined || cold.has(to) || hiddenOnRestore(to)) continue
      const before = saved.get(to)
      if (before && (before.kind !== 'file' || !before.version)) continue
      left.delete(moveId(entry))
      candidates.push({ from, to, entry, toVersion: before?.version ?? null })
    }
    const verified = new Set()
    await inPool(candidates, async (candidate) => {
      const source = saved.get(candidate.from)
      if (!source.digest) {
        // A cold restore deliberately read no bytes. Read the source only on an actual candidate.
        const response = await fetch(`${STORE}/files/${urlPath(candidate.from)}`)
        if (response.status === 404) {
          await response.body?.cancel()
          return
        }
        if (!response.ok) throw new Error(`reading moved file ${candidate.from}: ${response.status}`)
        const hash = createHash('sha256')
        for await (const chunk of response.body) hash.update(chunk)
        source.digest = hash.digest('hex')
      }
      try {
        if (await hashOf(candidate.to, candidate.entry.size) === source.digest) verified.add(candidate)
      } catch (error) {
        if (!GONE_CODES.has(error.code)) throw error
      }
    })
    return candidates.filter((candidate) => verified.has(candidate))
  }

  // Moves saved files in the store, with no upload: the agent's object copies each to its new path
  // and removes its old one as one pending job (POST /move). A file it did not move stays in
  // `stores` and `gone`, to be stored and removed as usual. Returns how many it moved.
  async function move(moves, stores, gone) {
    let moved = 0
    for (let i = 0; i < moves.length; i += REMOVE_BATCH) {
      const chunk = moves.slice(i, i + REMOVE_BATCH)
      const body = { moves: chunk.map(({ from, to, toVersion }) => ({ from, fromVersion: saved.get(from).version, to, toVersion, keepSource: cold.has(from) })) }
      const response = await fetch(`${STORE}/move`, { method: 'POST', body: JSON.stringify(body) })
      if (!response.ok) {
        await response.body?.cancel()
        throw new Error(`moving saved files: ${response.status}`)
      }
      const { moved: results } = await response.json()
      chunk.forEach(({ from, to, entry }, at) => {
        const result = results[at]
        if (result?.refused) {
          // The old path's copy stays: an entry the store refused has its inode (onlyCopy).
          stores.delete(to)
          return refused.set(to, entry)
        }
        if (!result?.version) return
        stores.delete(to)
        gone.delete(from)
        const digest = saved.get(from).digest
        saved.delete(from)
        refused.delete(to)
        remember(to, { ...entry, version: result.version, digest })
        moved++
      })
    }
    return moved
  }

  // The saved entries at `rel` and, when a folder is saved there, under it.
  function savedAt(rel) {
    if (!rel) return saved
    const at = new Map()
    const entry = saved.get(rel)
    if (entry) at.set(rel, entry)
    if (entry?.kind === 'dir') for (const [p, e] of saved) if (p.startsWith(`${rel}/`)) at.set(p, e)
    return at
  }

  // Saves what differs between the workspace and the store, at these paths and under them ('' is
  // the whole workspace). A changed path is looked through whole: a folder moved in brings files no
  // event names, and a folder nobody watches is looked through every time. Returns how many
  // entries it stored and removed.
  async function saveBatch(paths, again) {
    const stores = new Map()
    // Nothing leaves the store before what takes its place is in it. A moved file is moved by the
    // store in one pending job (move). A saved entry that is in the way of one to store waits in
    // `replaced` until that one is stored, and the entries of what left the workspace go last.
    const gone = new Map()
    // Paths of entries that were to replace saved ones and have left the workspace themselves.
    const vacated = new Set()
    let fullLook
    for (const rel of paths.includes('') ? [''] : paths) {
      const now = await scan(WORKSPACE, EXCLUDED, rel)
      const previous = savedAt(rel)
      // A watch can name just the old path of a move, or one child of a replacing folder.
      // Find both ends and all siblings before deciding which saved entries may be removed.
      if (rel && (replaced.size || hasLeafAbove(rel, (p) => saved.has(p) && saved.get(p).kind !== 'dir') ||
        [...previous].some(([p, entry]) => !now.has(p) || (entry.kind === 'dir') !== (now.get(p).kind === 'dir')))) {
        return saveBatch([''], again)
      }
      if (!rel) fullLook = now
      const inLook = (p) => !rel || p === rel || p.startsWith(`${rel}/`)
      for (const { by } of replaced.values()) if (!now.has(by) && inLook(by)) vacated.add(by)
      // A path the store refused that has left the workspace keeps no replacement waiting.
      for (const p of [...refused.keys()]) if (!now.has(p) && inLook(p)) refused.delete(p)
      // The file or link that is now above `p`, if any.
      const fileAbove = (p) => {
        for (let above = parent(p); above; above = parent(above)) if (now.has(above)) return now.get(above).kind === 'dir' ? null : above
        return null
      }
      for (const [p, entry] of now) if (!unchanged(saved.get(p), entry) && !unchanged(refused.get(p), entry)) stores.set(p, entry)
      for (const [p, entry] of [...previous]) {
        const current = now.get(p)
        // Stored again at the same key, or as it was.
        if (current && (current.kind === 'dir') === (entry.kind === 'dir')) continue
        const by = current ? p : fileAbove(p)
        if (by === null) {
          gone.set(p, entry)
          continue
        }
        replaced.set(keyOf(p, entry), { rel: p, entry, by })
        saved.delete(p)
      }
    }
    // A file or link saved above a path to store is a folder now, also when no event named it.
    for (const p of stores.keys()) {
      // Back since an earlier look of this batch found it gone.
      gone.delete(p)
      for (let above = parent(p); above && saved.get(above)?.kind !== 'dir'; above = parent(above)) {
        const entry = saved.get(above)
        if (!entry || stores.has(above)) continue
        replaced.set(keyOf(above, entry), { rel: above, entry, by: p })
        saved.delete(above)
      }
    }
    // Found gone by the look at its own path, and in the way by a look above it: it waits.
    for (const { rel, entry } of replaced.values()) if (gone.get(rel) === entry) gone.delete(rel)
    let stored = await move(await findMoves(stores, gone), stores, gone)
    let changed = 0
    await inPool([...stores], async ([rel, entry]) => {
      // A file removed since the look, or with a folder or a file in its way now, is saved as it is with the next batch.
      const outcome = await put(rel, entry).catch((error) => (GONE_CODES.has(error.code ?? error.cause?.code) ? 'changed' : Promise.reject(error)))
      if (outcome === 'changed') {
        changed++
        return again(rel)
      }
      if (outcome === 'refused') return refused.set(rel, entry)
      refused.delete(rel)
      // Stored again at a key that waited to be removed: it stays.
      replaced.delete(keyOf(rel, entry))
      remember(rel, { ...entry, ...outcome })
      stored++
    })
    // What a stored entry replaced leaves the store now, and so does what waited for an entry that
    // has left the workspace. The rest waits: its replacement, or an entry under it, changed while
    // it was uploaded (saved with the next batch), or the store cannot hold it.
    const unsaved = [...stores.keys(), ...refused.keys()].filter((p) => !saved.has(p))
    const incomplete = (by) => unsaved.some((p) => p === by || p.startsWith(`${by}/`))
    // A saved file with the inode, size and time of an entry the store refused is that file, moved
    // to a path the store cannot hold (a move keeps all three; a new file that got a freed inode does
    // not). Its stored copy is then the only one, so it stays while that entry does, and comes back
    // at the next start.
    const fileId = (entry) => `${entry.ino}:${entry.size}:${entry.mtimeMs}`
    const refusedFiles = new Set([...refused.values()].filter((entry) => entry.kind === 'file').map(fileId))
    const onlyCopy = (entry) => entry.kind === 'file' && refusedFiles.has(fileId(entry))
    // Restore discards children under a surviving leaf. A file moved under one still needs
    // its source, including when its bytes changed or a retry already uploaded the child.
    const hiddenSources = () => {
      const inodes = new Map()
      if (!replaced.size || !fullLook) return inodes
      for (const [rel, file] of fullLook) {
        if (file.kind !== 'file') continue
        for (let above = parent(rel); above; above = parent(above)) {
          if (!replaced.has(above)) continue
          if (!inodes.has(file.ino)) inodes.set(file.ino, new Set())
          inodes.get(file.ino).add(above)
        }
      }
      return inodes
    }
    let removed = 0
    // Removing one blocking leaf can make another source safe to remove. Commit that leaf
    // first, in its own completed removal, so replay after an interruption has the same order.
    while (replaced.size) {
      const hidden = hiddenSources()
      const ready = [...replaced.values()].filter(({ entry, by }) =>
        !onlyCopy(entry) && ((saved.has(by) && !incomplete(by)) || vacated.has(by)))
      let obsolete = ready.filter(({ rel, entry }) => {
        const blockers = hidden.get(entry.ino)
        // A file moved below its own old path becomes visible in the same deletion.
        return !blockers || (blockers.size === 1 && blockers.has(rel))
      })
      const afterExit = obsolete.length === 0
      if (afterExit) {
        // Two files can move under each other's replacing folders. Commit a closed group as
        // one durable decision. Its jobs all run before restore lists a single file.
        const group = new Map(ready.map((replacement) => [replacement.rel, replacement]))
        let size
        do {
          size = group.size
          for (const [rel, { entry }] of group) {
            if ([...(hidden.get(entry.ino) ?? [])].some((blocker) => !group.has(blocker))) group.delete(rel)
          }
        } while (group.size < size)
        obsolete = [...group.values()]
        if (!obsolete.length) break
      }
      await remove(obsolete.map(({ rel, entry }) => [rel, entry]), afterExit)
      for (const { rel, entry } of obsolete) replaced.delete(keyOf(rel, entry))
      removed += obsolete.length
    }
    // A file that changed while it was uploaded is saved with the next batch, and so is what left
    // the workspace: the file may be one that moved from there.
    if (changed > 0) {
      for (const rel of gone.keys()) again(rel)
      return { stored, removed }
    }
    // A file kept as the only copy stays saved, so a later look finds it gone again and removes it
    // once no refused entry is that file, or replaces it when something takes its path.
    const hidden = hiddenSources()
    const removable = [...gone].filter(([, entry]) => !onlyCopy(entry) && !hidden.has(entry.ino))
    if (removable.length < gone.size) console.error(`[cf-workspace-server] kept ${gone.size - removable.length} removed files whose new paths cannot be restored yet`)
    await remove(removable)
    for (const [rel] of removable) saved.delete(rel)
    return { stored, removed: removed + removable.length }
  }

  // Saves each change a moment after it happens, so a crash loses seconds of work. Batches go one at a time.
  // Returns a flush that saves what is still waiting at once, for a stop.
  function saveChanges() {
    const changed = new Set()
    let timer = null
    let saving = Promise.resolve()
    let wait = batchMs
    // Set once the last save before an exit begins: no batch starts beside it.
    let flushing = false
    const mark = (rel) => {
      changed.add(rel)
      if (flushing) return
      timer ??= setTimeout(() => {
        timer = null
        const batch = [...changed]
        changed.clear()
        saving = saving.then(() => saveBatch(batch, mark)).then(() => {
          wait = batchMs
        }, (error) => {
          wait = Math.min(wait * 2, RETRY_MAX_MS)
          console.error(`[cf-workspace-server] saving changes failed; trying again in ${wait / 1000} s:`, error)
          for (const rel of batch) mark(rel)
        })
      }, wait)
    }
    // Past the system's watch limit a folder gets no watch, and nothing would report its changes.
    const unwatched = new Set()
    const unwatch = watchTree(WORKSPACE, EXCLUDED, mark, (rel, error) => {
      if (unwatched.size === 0) console.error(`[cf-workspace-server] cannot watch /${rel} (${error?.code ?? error}); folders like it are scanned every ${POLL_MS / 1000} s instead`)
      unwatched.add(rel)
    })
    const poll = setInterval(() => {
      for (const rel of unwatched) {
        if (!rel || !fs.existsSync(path.join(WORKSPACE, rel))) unwatched.delete(rel)
        else mark(rel)
      }
    }, POLL_MS)
    poll.unref()
    stopWatching = () => {
      unwatch()
      clearInterval(poll)
      clearTimeout(timer)
    }
    // The whole workspace, after the batch that is being saved: a change no event named is saved
    // too. It fails while a change is still not saved, so that no stop follows it.
    saveAll = () => {
      const all = saving.then(() => saveFully(['']).catch((error) => {
        for (const rel of error.unsaved ?? []) mark(rel)
        throw error
      }))
      saving = all.catch(() => {})
      return all
    }
    return async () => {
      flushing = true
      clearTimeout(timer)
      timer = null
      // After the batch that was being saved: what it left for a next one is saved here too.
      await saving
      const batch = [...changed]
      changed.clear()
      // The agent has exited, so a file that changed while it was uploaded is as it stays: it is saved once more.
      const last = saving.then(() => (batch.length > 0 ? saveFully(batch) : undefined))
      saving = last.catch(() => {})
      await last
    }
  }

  // Saves these paths, and again what changed while it was uploaded, up to LAST_SAVE_TRIES times.
  // Fails when something is still not saved then, with those paths as the error's `unsaved`.
  async function saveFully(paths) {
    let total = { stored: 0, removed: 0 }
    let batch = paths
    for (let tries = 0; batch.length > 0 && tries < LAST_SAVE_TRIES; tries++) {
      const again = []
      const { stored, removed } = await saveBatch(batch, (rel) => again.push(rel))
      total = { stored: total.stored + stored, removed: total.removed + removed }
      batch = again
    }
    if (batch.length === 0) return total
    throw Object.assign(new Error(`${batch.length} changes were not saved after ${LAST_SAVE_TRIES} tries: ${batch.slice(0, 10).join(', ')}`), { unsaved: batch })
  }

  /** The absolute path of a relative path inside the workspace; null for anything else. */
  function insideWorkspace(rel) {
    if (typeof rel !== 'string' || !rel || rel.includes('\0') || rel.split('/').some((part) => part === '' || part === '.' || part === '..')) return null
    return path.join(WORKSPACE, rel)
  }

  /** The server's requests: /state, /list, /restore, /restore-pack, /save, /launch and /append. */
  async function handle(req, res) {
    const route = `${req.method} ${new URL(req.url, 'http://local').pathname}`
    try {
      if (route === 'GET /state') return json(res, { launched: agent !== null })

      // The start lists the saved files here: the requests of one call from the agent's object can
      // wait on only 6 at a time (a Cloudflare limit), while each of the container's is a call of its own.
      if (route === 'POST /list' && req.headers['x-restore-budget-ms'] === undefined) return json(res, await listSaved())

      if (route === 'POST /restore' || route === 'POST /list') {
        if (agent) return end(res, 409, 'the agent is already running')
        const local = route === 'POST /list'
        const { files, cold: coldPaths = [] } = local ? await planRestore(Number(req.headers['x-restore-budget-ms'])) : await readJson(req)
        const leave = new Set(coldPaths)
        const cold = files.filter((file) => leave.has(file.path))
        const hot = files.filter((file) => !leave.has(file.path))
        if (cold.length) await keepCold(cold)
        const missing = await restore(hot)
        if (missing.length) console.error(`[workspace] restored without ${missing.length} files whose bytes are missing: ${missing.join(', ')}`)
        if (local) return end(res, 204, '')
        return end(res, 200, `restored ${hot.length - missing.length} files${cold.length ? `; kept ${cold.length} in the store` : ''}${missing.length ? `; left out ${missing.length} whose bytes are missing` : ''}`)
      }

      if (route === 'POST /restore-pack') {
        if (agent) return end(res, 409, 'the agent is already running')
        const { unpacked, fromStore, cold: kept, missing, firstError } = await restoreFromPack(await readJson(req))
        if (missing.length) console.error(`[workspace] restored without ${missing.length} files whose bytes are missing: ${missing.join(', ')}`)
        // The agent's object reports firstError: a restore that worked only on a retry still says why the first try failed.
        return json(res, { summary: `unpacked ${unpacked} entries; restored ${fromStore} from the store; kept ${kept} in the store`, ...(firstError ? { firstError } : {}) })
      }

      // Before launch, /workspace is not (yet) the agent's: saving it could replace a good one.
      if (route === 'POST /save') {
        if (!agent) return end(res, 409, 'the agent has not been launched')
        const { stored, removed } = await saveAll()
        return end(res, 200, `${stored} stored, ${removed} removed`)
      }

      if (route === 'POST /launch') {
        if (!agent) {
          agent = launch()
          agent.on('exit', (code) => {
            console.error(`[cf-workspace-server] agent exited with ${code}`)
            if (stopping) return
            // It ended by itself: the changes of its last seconds are saved before the container goes with them.
            stopping = true
            setTimeout(() => exit(code ?? 1), LAST_SAVE_MS).unref()
            flushChanges()
              .catch((error) => console.error('[cf-workspace-server] saving the last changes failed:', error))
              .finally(() => exit(code ?? 1))
          })
          flushChanges = saveChanges()
        }
        return end(res, 200, 'launched')
      }

      // One write at the end of the file, so the bytes land whole next to what the agent's own
      // process appends to the same file (a session's transcript). A caller that read the file and
      // wrote it back would lose the lines written in between.
      if (route === 'POST /append') {
        const abs = insideWorkspace(new URL(req.url, 'http://local').searchParams.get('path'))
        if (!abs) return end(res, 400, 'not a path inside the workspace')
        const bytes = Buffer.concat(await Array.fromAsync(req))
        await fs.promises.mkdir(path.dirname(abs), { recursive: true })
        try {
          await fs.promises.appendFile(abs, bytes)
        } catch (error) {
          if (error?.code === 'EISDIR') return end(res, 409, 'not a file')
          throw error
        }
        return end(res, 200, 'appended')
      }

      end(res, 404, 'not found')
    } catch (error) {
      end(res, 500, String(error))
    }
  }

  // The container's first request to the store is slow (~1 s); made while AgentDurableObject still
  // waits for the server's port, the restore does not pay for it.
  function warm() {
    fetch(`${STORE}/warm`).then((response) => response.body?.cancel()).catch(() => {})
  }

  // Cloudflare sends SIGTERM when the agent's object stops the container: the agent stops, then the
  // changes of the last seconds are saved before this process exits.
  function stop(signal) {
    if (!agent) return exit(0)
    // A second signal does not cut the last save short.
    if (stopping) return
    stopping = true
    const saveAndExit = () => {
      // The save gets the time a large file needs, but a store that never answers does not keep the container up.
      setTimeout(() => exit(1), LAST_SAVE_MS).unref()
      flushChanges().then(async () => {
        // Everything is saved: a pack made now is what the store holds. A failed pack is only a slower next start.
        await packAndSeal().catch((error) => console.error('[cf-workspace-server] packing the workspace failed; the next start copies its files one by one:', error))
        exit(0)
      }, (error) => {
        console.error('[cf-workspace-server] saving the last changes failed:', error)
        exit(1)
      })
    }
    if (agent.exitCode !== null || agent.signalCode !== null) return saveAndExit()
    agent.once('exit', saveAndExit)
    agent.kill(signal)
    setTimeout(() => agent.kill('SIGKILL'), AGENT_EXIT_MS).unref()
  }

  /** Stops watching the workspace, without a last save: for a test that is done with it. */
  const close = () => stopWatching()

  return { handle, warm, stop, close }
}
