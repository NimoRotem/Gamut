/**
 * One agent's saved workspace: its files while no container holds them. Each file is one R2
 * object whose key is the file's path, with its mode and time as the object's metadata. A link is
 * an object with no bytes that names its target, and a folder is an object whose key ends in `/`.
 * Nothing else records the files: the keys are the workspace.
 *
 * Writing or removing one object is atomic. A change of several objects (a move: store the new
 * path, then remove the old one) is not, so the removals of a save are pending jobs of
 * AgentDurableObject until they are done (workspace_jobs). A file or link at a path hides what is
 * stored under that path: a folder that replaced it is complete only once the file is removed.
 *
 * A running container leaves some files in R2 and reads them there when the agent uses them (its
 * cold files), so those objects stay as they are until the container is gone. A change it saves
 * at such a path is staged beside the files, under `staged/`, and becomes a pending job that runs
 * once it has exited.
 *
 * AgentDurableObject decides when the saved files may change: one change at a time, and only
 * while the agent's container does not hold the files. A running container saves its own changes
 * through the Worker (serveWorkspaceRequest).
 */
import type { R2Bucket, R2Object } from 'cloudflare:workers'
import { WorkspaceFileError } from '@shared/lib/agent-actor/workspace-path'
import type { ByteRange, StoredEntry } from '../cloudflare-container-control'

// Modes of a file and of a folder first made while the agent sleeps, and of a file saved with none.
const NEW_FILE_MODE = 0o644
const NEW_FOLDER_MODE = 0o755
// The part size of a streamed write: R2 takes parts of one size, at least 5 MiB, but the last.
const STREAM_PART_BYTES = 8 * 1024 * 1024
// R2 takes at most 5 GiB, less 5 MiB, in one put. A file above this goes to R2 in parts.
const SINGLE_PUT_MAX_BYTES = 4 * 1024 ** 3
// Links followed in a row before a path counts as not found, as a filesystem gives up on a loop.
const MAX_LINK_HOPS = 8
// R2 takes no longer key.
const MAX_KEY_BYTES = 1024
// R2 deletes at most 1,000 keys per call.
const DELETE_BATCH = 1000

/** One entry of the saved workspace, as a restore sends it to the container. */
export type WorkspaceFile = {
  path: string
  size: number
  mode: number
  mtimeMs?: number
  kind?: 'file' | 'symlink' | 'dir'
  /** A symlink's target. */
  target?: string | null
  /** The R2 version of the entry's object. */
  version?: string
}

/** A saved entry's place under the files: its path, with `/` at the end for a folder. */
export const savedKey = (file: Pick<WorkspaceFile, 'path' | 'kind'>): string => (file.kind === 'dir' ? `${file.path}/` : file.path)

/** An object of a listing of the saved files, as the container sends it (page). */
export type ListedObject = Pick<R2Object, 'key' | 'size' | 'version' | 'customMetadata'>

/** A saved object's metadata: an octal mode and a time in ms, or a link's target. */
function metadataOf(file: Pick<WorkspaceFile, 'mode' | 'mtimeMs' | 'kind' | 'target'>): Record<string, string> {
  if (file.kind === 'symlink') return { link: file.target ?? '' }
  return { mode: file.mode.toString(8), ...(file.mtimeMs ? { mtime: String(Math.round(file.mtimeMs)) } : {}) }
}

/** The entry an object under the files stands for; `key` is its place there. */
function savedFile(key: string, object: ListedObject): WorkspaceFile {
  const { mode, mtime, link } = object.customMetadata ?? {}
  if (link !== undefined) return { path: key, size: 0, mode: 0o777, kind: 'symlink', target: link, version: object.version }
  const folder = key.endsWith('/')
  return {
    path: folder ? key.slice(0, -1) : key,
    size: object.size,
    mode: mode === undefined ? (folder ? NEW_FOLDER_MODE : NEW_FILE_MODE) : parseInt(mode, 8) & 0o7777,
    ...(mtime === undefined ? {} : { mtimeMs: Number(mtime) }),
    kind: folder ? 'dir' : 'file',
    version: object.version,
  }
}

/**
 * A pending job on the saved files: put the staged object at `key`; or move `key` to `target`
 * (copy it there, then remove it); or else remove `key`. A removal or a move with a `version`
 * touches only that version of the object at `key`: a newer one stored since stays.
 */
export type WorkspaceJob = { key: string; version: string | null; staged: string | null; target: string | null; targetVersion: string | null }

/**
 * A saved file the running container moved: `from` holding `fromVersion` to `to`, which holds
 * `toVersion` (null: nothing). `keepSource`: the container still reads the object at `from` (a cold file).
 */
export type WorkspaceMove = { from: string; fromVersion: string; to: string; toVersion: string | null; keepSource: boolean }

export class SavedWorkspace {
  private readonly files: string
  private readonly staged: string
  private readonly packs: string

  constructor(
    private readonly bucket: R2Bucket,
    private readonly objectId: string,
    /** The most bytes one put takes. A test passes a small one. */
    private readonly singlePutMaxBytes = SINGLE_PUT_MAX_BYTES,
  ) {
    this.files = `agents/${objectId}/files/`
    this.staged = `agents/${objectId}/staged/`
    // A pack copies files for a faster start (container/workspace-pack.mjs): it is never what they are.
    this.packs = `agents/${objectId}/pack/`
  }

  /** Stores a pack or its manifest (`<generation>.tar.zst`, `<generation>.json`), streamed in parts. */
  async savePack(name: string, body: ReadableStream<Uint8Array>): Promise<void> {
    await this.putInParts(this.packs + name, body)
  }

  /** A pack or manifest, or with `range` part of it; `size` is the whole object's. */
  packBytes(name: string, range?: { offset: number; length: number }): Promise<{ body: ReadableStream<Uint8Array>; size: number } | null> {
    return this.bucket.get(this.packs + name, range ? { range } : undefined)
  }

  /** Removes every pack and manifest but those of `keep`. */
  async dropPacksExcept(keep: string | null): Promise<void> {
    const keys: string[] = []
    for await (const page of this.pages(this.packs)) {
      for (const object of page.objects) if (!keep || !object.key.startsWith(`${this.packs}${keep}.`)) keys.push(object.key)
    }
    for (let i = 0; i < keys.length; i += DELETE_BATCH) await this.bucket.delete(keys.slice(i, i + DELETE_BATCH))
  }

  /** The saved entries at `rel` and under it, as a restore sends them to the container. */
  async entriesAt(rel: string): Promise<WorkspaceFile[]> {
    const objects: ListedObject[] = []
    const at = await this.bucket.head(this.files + rel)
    if (at) objects.push(at)
    for await (const page of this.pages(`${this.files}${rel}/`)) objects.push(...page.objects)
    return objects.map((object) => savedFile(object.key.slice(this.files.length), object))
  }

  /** A file, a folder's children, or null when neither exists. A link to a file reads as that file, at the link's path. */
  async entry(rel: string): Promise<StoredEntry | StoredEntry[] | null> {
    const file = rel ? await this.fileAt(rel) : null
    if (file) return fileEntry(rel, file.object)
    const prefix = this.files + (rel ? `${rel}/` : '')
    const children: StoredEntry[] = []
    let exists = !rel
    for await (const page of this.pages(prefix, '/')) {
      exists ||= page.objects.length > 0 || page.delimitedPrefixes.length > 0
      for (const object of page.objects) {
        // Not the folder's own object, and links are not listed while asleep: one is read through to its file (fileAt).
        if (object.key === prefix || object.customMetadata?.link !== undefined) continue
        children.push(fileEntry(object.key.slice(this.files.length), object))
      }
      for (const folder of page.delimitedPrefixes) {
        const path = folder.slice(this.files.length, -1)
        children.push({ name: path.slice(path.lastIndexOf('/') + 1), path, type: 'directory' })
      }
    }
    return exists ? children.sort((a, b) => (a.path < b.path ? -1 : 1)) : null
  }

  // Streamed, not read whole: a large file would not fit in the object's memory.
  async read(rel: string, range?: ByteRange): Promise<{ size: number; stream: ReadableStream<Uint8Array> } | null> {
    const file = await this.fileAt(rel)
    if (!file) return null
    const size = file.object.size
    // A range that starts at or past the end reads nothing, and one that ends past it stops at the end, as a file read does.
    if (range && range.start >= size) return { size, stream: new ReadableStream({ start: (controller) => controller.close() }) }
    const r2Range = range && { offset: range.start, ...(range.end === undefined ? {} : { length: Math.min(range.end, size - 1) - range.start + 1 }) }
    const object = await this.bucket.get(this.files + file.path, r2Range ? { range: r2Range } : undefined)
    return object ? { size, stream: object.body } : null
  }

  /**
   * The file at `rel`, or the one the link there leads to, following links in a row, inside the
   * workspace. Null for anything else: nothing there, a folder, a link out of the workspace or to a folder, or a loop.
   */
  /** The R2 version of the saved entry at `key` (a folder's key ends in `/`), or null when there is none. */
  async versionAt(key: string): Promise<string | null> {
    return (await this.bucket.head(this.files + key))?.version ?? null
  }

  private async fileAt(rel: string): Promise<{ path: string; object: R2Object } | null> {
    let path = rel
    for (let hop = 0; hop < MAX_LINK_HOPS; hop++) {
      const object = await this.bucket.head(this.files + path)
      if (!object) return null
      const target = object.customMetadata?.link
      if (target === undefined) return { path, object }
      const next = linkTarget(path, target)
      if (next === null) return null
      path = next
    }
    return null
  }

  /** Writes one file, with `mode` or else the mode it had. */
  async write(rel: string, bytes: Uint8Array, mode?: number): Promise<void> {
    await this.refuseWrite(rel)
    await this.bucket.put(this.files + rel, bytes, { customMetadata: await this.writtenNow(rel, mode) })
  }

  /** Writes one file from a stream, never holding it whole: it goes to R2 in parts of one size. */
  async writeStream(rel: string, body: ReadableStream<Uint8Array>, mode?: number): Promise<void> {
    await this.refuseWrite(rel)
    await this.putInParts(this.files + rel, body, await this.writtenNow(rel, mode))
  }

  /** Stores a stream at `key` in parts of one size, never holding it whole. With `size`: only when the stream is that long. */
  private async putInParts(key: string, body: ReadableStream<Uint8Array>, customMetadata?: Record<string, string>, size?: number): Promise<string> {
    const upload = await this.bucket.createMultipartUpload(key, { customMetadata })
    const parts: Awaited<ReturnType<typeof upload.uploadPart>>[] = []
    let buffer = new Uint8Array(STREAM_PART_BYTES)
    let filled = 0
    let total = 0
    const send = async (bytes: Uint8Array) => {
      parts.push(await upload.uploadPart(parts.length + 1, bytes))
    }
    try {
      const reader = body.getReader()
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        total += value.byteLength
        for (let offset = 0; offset < value.byteLength;) {
          const taken = Math.min(STREAM_PART_BYTES - filled, value.byteLength - offset)
          buffer.set(value.subarray(offset, offset + taken), filled)
          filled += taken
          offset += taken
          if (filled === STREAM_PART_BYTES) {
            await send(buffer)
            buffer = new Uint8Array(STREAM_PART_BYTES)
            filled = 0
          }
        }
      }
      if (size !== undefined && total !== size) throw new TypeError(`The stream is ${total} bytes long, not ${size}`)
      if (filled > 0 || parts.length === 0) await send(buffer.subarray(0, filled))
      return (await upload.complete(parts)).version
    } catch (error) {
      await upload.abort().catch(() => {})
      throw error
    }
  }

  /** Adds bytes to the end of a file, or makes it. */
  async append(rel: string, bytes: Uint8Array): Promise<void> {
    const current = await this.read(rel)
    const before = current ? new Uint8Array(await new Response(current.stream).arrayBuffer()) : new Uint8Array()
    const next = new Uint8Array(before.byteLength + bytes.byteLength)
    next.set(before)
    next.set(bytes, before.byteLength)
    await this.write(rel, next)
  }

  /** Keeps an empty folder, unless something is already at the path or under it. */
  async mkdir(rel: string): Promise<void> {
    const parent = await this.nonFolderParent(rel)
    if (parent) throw new WorkspaceFileError('not-a-directory', `Cannot make the folder ${rel}: ${parent} is not a folder`)
    const taken = (await this.bucket.head(this.files + rel)) !== null || (await this.isFolder(rel))
    if (!taken) await this.bucket.put(`${this.files}${rel}/`, new Uint8Array(), { customMetadata: metadataOf({ mode: NEW_FOLDER_MODE, mtimeMs: Date.now() }) })
  }

  /** The key and version of the object at `rel`, and of each one under it: what removing `rel` removes. */
  async objectsAt(rel: string): Promise<Array<{ key: string; version: string }>> {
    const at = await this.bucket.head(this.files + rel)
    const found = at ? [{ key: rel, version: at.version }] : []
    for await (const page of this.pages(`${this.files}${rel}/`)) {
      for (const object of page.objects) found.push({ key: object.key.slice(this.files.length), version: object.version })
    }
    return found
  }

  /**
   * Every saved entry, as a restore sends them to the container. `listed`: the objects of a listing
   * the container made of pages (page), in place of one made here.
   */
  async list(listed?: ListedObject[]): Promise<WorkspaceFile[]> {
    let objects: ListedObject[]
    if (listed) {
      // In key order, as one listing has them: coldFiles keeps that order among files of one size.
      objects = listed.map((object) => ({ ...object, key: this.files + object.key })).sort((a, b) => (a.key < b.key ? -1 : 1))
    } else {
      objects = []
      for await (const page of this.pages(this.files)) objects.push(...page.objects)
    }
    return (await this.withoutHidden(objects)).map((object) => savedFile(object.key.slice(this.files.length), object))
  }

  /**
   * One page of a listing of the saved files, with keys under the files: of every entry, or with
   * `folder` ('' for the top, else ending in `/`) of what is right under it, and its folders.
   */
  async page(folder: string | null, cursor?: string): Promise<{ objects: ListedObject[]; folders: string[]; cursor?: string }> {
    const page = await this.bucket.list({ prefix: this.files + (folder ?? ''), cursor, delimiter: folder === null ? undefined : '/', include: ['customMetadata'] })
    return {
      objects: page.objects.map(({ key, size, version, customMetadata }) => ({ key: key.slice(this.files.length), size, version, customMetadata })),
      folders: page.delimitedPrefixes.map((prefix) => prefix.slice(this.files.length)),
      ...(page.truncated ? { cursor: page.cursor } : {}),
    }
  }

  /**
   * A container stores an entry before it removes what the entry replaces, so one that ended in
   * between left both: a file or link at a path, and a folder there with what is under it. The file
   * wins. When a folder replaced it, the file's removal is the step that completes the folder, so a
   * folder under a file that is still there is incomplete. When a file replaced a folder, the file
   * is complete, as R2 stores an object whole. What is under the file is removed here, and left out.
   */
  private async withoutHidden(objects: ListedObject[]): Promise<ListedObject[]> {
    const leaves = new Set(objects.filter((object) => !object.key.endsWith('/')).map((object) => object.key))
    const hidden = (object: ListedObject) => {
      for (let slash = object.key.indexOf('/', this.files.length); slash !== -1; slash = object.key.indexOf('/', slash + 1)) {
        if (leaves.has(object.key.slice(0, slash))) return true
      }
      return false
    }
    const keys = objects.filter(hidden).map((object) => object.key)
    if (keys.length === 0) return objects
    for (let i = 0; i < keys.length; i += DELETE_BATCH) await this.bucket.delete(keys.slice(i, i + DELETE_BATCH))
    return objects.filter((object) => !hidden(object))
  }

  /** The bytes of the object at `key`, as the container reads a file it restores or left in R2. */
  bytes(key: string, range?: { offset: number; length: number }): Promise<{ body: ReadableStream<Uint8Array> } | null> {
    return this.bucket.get(this.files + key, range ? { range } : undefined)
  }

  /**
   * Saves one entry of the running container: a file's `body`, of `file.size` bytes, or a link or
   * a folder, which have none. R2 keeps a file only when its body is that long. Returns the
   * version R2 gave the object.
   */
  async save(file: WorkspaceFile, body: ReadableStream<Uint8Array> | null): Promise<string> {
    return this.store(this.files + savedKey(file), file, body)
  }

  /**
   * As save, beside the files: for an entry at a path whose object the container still reads.
   * Returns the staged object's name, for the pending job that puts it in place (runJob).
   */
  async stage(file: WorkspaceFile, body: ReadableStream<Uint8Array> | null): Promise<string> {
    const name = crypto.randomUUID()
    await this.store(this.staged + name, file, body)
    return name
  }

  private async store(key: string, file: WorkspaceFile, body: ReadableStream<Uint8Array> | null): Promise<string> {
    if (body && (file.kind === undefined || file.kind === 'file')) return this.putSized(key, body, file.size, metadataOf(file))
    return (await this.bucket.put(key, new Uint8Array(), { customMetadata: metadataOf(file) })).version
  }

  /** Stores a stream of `size` bytes at `key`, and nothing when it is not that long: in one put, or in parts when it is too large for one. */
  private async putSized(key: string, body: ReadableStream<Uint8Array>, size: number, customMetadata?: Record<string, string>): Promise<string> {
    if (size > this.singlePutMaxBytes) return this.putInParts(key, body, customMetadata, size)
    return (await this.bucket.put(key, body.pipeThrough(new FixedLengthStream(size)), { customMetadata })).version
  }

  /**
   * Runs one pending job. Running it again after it ended part way does the same: a staged object
   * that is gone was put in place already, and a removal of a version that is gone is done.
   */
  async runJob(job: WorkspaceJob): Promise<void> {
    if (!this.fits(job.key)) return
    const key = this.files + job.key
    if (job.target !== null && job.version !== null) {
      const copied = await this.copy({ from: job.key, fromVersion: job.version, to: job.target, toVersion: job.targetVersion })
      if (copied === null) return
    }
    if (job.staged !== null) {
      const staged = await this.bucket.get(this.staged + job.staged)
      if (staged) await this.putSized(key, staged.body, staged.size, staged.customMetadata)
      await this.bucket.delete(this.staged + job.staged)
      return
    }
    if (job.version !== null && (await this.bucket.head(key))?.version !== job.version) return
    await this.bucket.delete(key)
  }

  /**
   * The copy of a move: the object at `from` goes to `to` with its metadata, when `from` still holds
   * `fromVersion` and `to` still holds `toVersion` (null: nothing there). Only a copy of that
   * specific upload counts as success, including a retry after R2 committed the copy but its
   * reply was lost. A conflict returns null so the caller keeps the source.
   */
  async copy(move: Pick<WorkspaceMove, 'from' | 'fromVersion' | 'to' | 'toVersion'>): Promise<string | null> {
    const targetKey = this.files + move.to
    const target = await this.bucket.head(targetKey)
    if (target?.customMetadata?.['move-source-version'] === move.fromVersion) return target.version
    if ((target?.version ?? null) !== move.toVersion) return null
    const source = await this.bucket.get(this.files + move.from)
    if (source?.version !== move.fromVersion) {
      await source?.body.cancel()
      return null
    }
    return this.putSized(targetKey, source.body, source.size, { ...source.customMetadata, 'move-source-version': source.version })
  }

  /** Deletes staged objects that no job puts in place any more. */
  async dropStaged(names: string[]): Promise<void> {
    for (let i = 0; i < names.length; i += DELETE_BATCH) await this.bucket.delete(names.slice(i, i + DELETE_BATCH).map((name) => this.staged + name))
  }

  /**
   * Deletes the observed version of each object, or the current object for an unversioned key.
   * A key too long for R2 is left out: nothing was stored there (fits).
   */
  async removeEntries(entries: Array<Pick<WorkspaceJob, 'key' | 'version'>>): Promise<void> {
    const current = await inPool(entries.filter(({ key }) => this.fits(key)), async ({ key, version }) => {
      const objectKey = this.files + key
      if (version === null) return objectKey
      return (await this.bucket.head(objectKey))?.version === version ? objectKey : null
    })
    const stored = current.filter((key) => key !== null)
    for (let i = 0; i < stored.length; i += DELETE_BATCH) await this.bucket.delete(stored.slice(i, i + DELETE_BATCH))
  }

  /** Deletes everything saved for the agent. */
  async purge(): Promise<void> {
    await this.deleteUnder(`agents/${this.objectId}/`)
  }

  /** False for a key R2 cannot hold. */
  fits(key: string): boolean {
    return new TextEncoder().encode(this.files + key).byteLength <= MAX_KEY_BYTES
  }

  /** The metadata of a file written now, with `mode` or else the mode the file there had. */
  private async writtenNow(rel: string, mode?: number): Promise<Record<string, string>> {
    const previous = mode === undefined ? await this.bucket.head(this.files + rel) : null
    const kept = previous && previous.customMetadata?.link === undefined ? savedFile(rel, previous).mode : undefined
    return metadataOf({ mode: mode ?? kept ?? NEW_FILE_MODE, mtimeMs: Date.now() })
  }

  /** As the agent's disk would refuse it: the saved workspace cannot hold a file and a folder at one path. */
  private async refuseWrite(rel: string): Promise<void> {
    const [parent, isFolder] = await Promise.all([this.nonFolderParent(rel), this.isFolder(rel)])
    if (parent) throw new WorkspaceFileError('not-a-directory', `Cannot write ${rel}: ${parent} is not a folder`)
    if (isFolder) throw new WorkspaceFileError('not-a-file', `Cannot write ${rel}: it is a folder`)
  }

  /** True when a folder is at `rel`: its own object, or anything under it. */
  private async isFolder(rel: string): Promise<boolean> {
    return (await this.bucket.list({ prefix: `${this.files}${rel}/`, limit: 1 })).objects.length > 0
  }

  /** The nearest folder above `rel` that the saved workspace holds as a file or a link; null when there is none. */
  private async nonFolderParent(rel: string): Promise<string | null> {
    const parts = rel.split('/')
    const parents = Array.from({ length: parts.length - 1 }, (_, i) => parts.slice(0, parts.length - 1 - i).join('/'))
    const objects = await Promise.all(parents.map((parent) => this.bucket.head(this.files + parent)))
    return parents.find((_, i) => objects[i] !== null) ?? null
  }

  private async deleteUnder(prefix: string): Promise<void> {
    for await (const page of this.pages(prefix)) {
      if (page.objects.length > 0) await this.bucket.delete(page.objects.map((object) => object.key))
    }
  }

  /** The objects under `prefix`, a page at a time, each with its metadata. With `delimiter`, only what is right under it. */
  private async *pages(prefix: string, delimiter?: string) {
    let cursor: string | undefined
    do {
      const page = await this.bucket.list({ prefix, cursor, delimiter, include: ['customMetadata'] })
      yield page
      cursor = page.truncated ? page.cursor : undefined
    } while (cursor)
  }
}

/**
 * Runs `run` on each item, `parallel` at a time, and answers the results in order. After a failure
 * no further item starts, and the failure is thrown once the running ones have ended: a caller
 * that tries again never runs beside a call of the failed try.
 */
export async function inPool<T, R>(items: T[], run: (item: T) => Promise<R>, parallel = 16): Promise<R[]> {
  const results: R[] = new Array<R>(items.length)
  let next = 0
  let failure: { error: unknown } | undefined
  await Promise.all(Array.from({ length: Math.min(parallel, items.length) }, async () => {
    while (next < items.length && !failure) {
      const at = next++
      try {
        results[at] = await run(items[at])
      } catch (error) {
        failure ??= { error }
      }
    }
  }))
  if (failure) throw failure.error
  return results
}

/** A path inside the workspace: relative, with no empty, `.` or `..` part. */
export function isWorkspacePath(value: unknown): value is string {
  if (typeof value !== 'string' || value === '' || value.includes('\0')) return false
  return value.split('/').every((part) => part !== '' && part !== '.' && part !== '..')
}

/** A saved entry's key: a path inside the workspace, with `/` at the end for a folder. */
export function isSavedKey(value: unknown): value is string {
  return typeof value === 'string' && isWorkspacePath(value.endsWith('/') ? value.slice(0, -1) : value)
}

/** Where a link at `rel` points, as a workspace path, or null when it points outside the workspace. */
export function linkTarget(rel: string, target: string): string | null {
  let rest = target
  if (rest === '/workspace' || rest.startsWith('/workspace/')) rest = rest.slice('/workspace/'.length)
  else if (rest.startsWith('/')) return null
  const parts = target.startsWith('/') ? [] : rel.split('/').slice(0, -1)
  for (const part of rest.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') {
      if (parts.length === 0) return null
      parts.pop()
    } else parts.push(part)
  }
  return parts.length ? parts.join('/') : null
}

function fileEntry(path: string, object: R2Object): StoredEntry {
  const { size, mode, mtimeMs } = savedFile(path, object)
  return {
    name: path.slice(path.lastIndexOf('/') + 1),
    path,
    type: 'file',
    size,
    mode,
    ...(mtimeMs ? { modifiedAt: new Date(mtimeMs).toISOString() } : {}),
  }
}
