/**
 * Changes made inside a folder that is held open: make the folders a path
 * needs, remove a tree, write a file so that it appears whole or not at all,
 * copy a file in.
 *
 * Every change here names one entry in a held folder. The folder was reached
 * beneath the workspace root (`open-beneath.ts`), and once it is held its name
 * no longer matters: an agent that swaps the name for a link out, between the
 * moment the folder is opened and the moment something is created, renamed or
 * removed in it, redirects nothing. That is what a call that takes a path
 * cannot offer, however carefully the path is checked first.
 */
import * as fs from 'fs'
import { tempNameFor } from '@shared/lib/utils/file-storage'
import { factsOf, NativeCallError, type FileFacts, type NativeCalls } from './native-calls'
import { openBeneath, statName, type Beneath } from './open-beneath'
import { settleAll } from './settle-all'
import { onceMoreIfStale } from './stale-handle'
import { noteStorageCall } from './storage-observer'

// Read when used, not when this module loads: a test that replaces `fs` with a fake may leave `constants` out,
// and this module is imported by code such a test loads without ever touching a workspace.
const C = new Proxy({} as typeof fs.constants, { get: (_target, name) => fs.constants[name as keyof typeof fs.constants] })
const folderFlags = (): number => C.O_RDONLY | C.O_DIRECTORY

let heldFolderHook: (() => void | Promise<void>) | null = null

/**
 * Called once a folder is held and before anything is changed in it, so a
 * test can swap the folder's name for a link at exactly the moment an agent
 * would want to.
 */
export function setHeldFolderHookForTests(hook: (() => void | Promise<void>) | null): void {
  heldFolderHook = hook
}

function codeOf(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null ? (error as { code?: string }).code : undefined
}

function fail(syscall: string, code: string): NativeCallError {
  return new NativeCallError(syscall, code, 0)
}

/**
 * Open the folder at `relativeDir` beneath the root, held for the caller to
 * act in and then close. With `create`, the folders that are missing are made
 * on the way, each one inside the held folder above it.
 *
 * `''` is the root itself. A file where a folder should be is `ENOTDIR`.
 */
export async function openFolder(beneath: Beneath, rootFd: number, relativeDir: string, options: { create: boolean }): Promise<number> {
  let folder: number
  try {
    folder = await openBeneath(beneath, rootFd, relativeDir, folderFlags())
  } catch (error) {
    if (!options.create || codeOf(error) !== 'ENOENT') throw error
    folder = await makeFolders(beneath, rootFd, relativeDir)
  }
  try {
    await heldFolderHook?.()
  } catch (error) {
    await beneath.calls.close(folder)
    throw error
  }
  return folder
}

/**
 * Run `act` with the folder at `relativeDir` held, and close it after. The
 * root folder is held already and is used as it is: a file written straight
 * into the workspace root costs no folder lookup of its own.
 */
export async function withFolder<T>(
  beneath: Beneath,
  rootFd: number,
  relativeDir: string,
  options: { create: boolean },
  act: (folderFd: number) => Promise<T>,
): Promise<T> {
  if (relativeDir === '') {
    await heldFolderHook?.()
    return act(rootFd)
  }
  const folder = await openFolder(beneath, rootFd, relativeDir, options)
  try {
    return await act(folder)
  } finally {
    await beneath.calls.close(folder)
  }
}

/** Walk down `relativeDir`, making each folder that is not there inside the one above, which is held. */
async function makeFolders(beneath: Beneath, rootFd: number, relativeDir: string): Promise<number> {
  const { calls } = beneath
  const parts = relativeDir.split('/').filter((part) => part !== '' && part !== '.')
  let parent = await openBeneath(beneath, rootFd, '', folderFlags())
  try {
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i]!
      const prefix = parts.slice(0, i + 1).join('/')
      let next: number
      try {
        next = await openBeneath(beneath, rootFd, prefix, folderFlags())
      } catch (error) {
        if (codeOf(error) !== 'ENOENT') throw error
        // Not there: make it in the folder above, which is held, so it is made where that folder is.
        // EEXIST is someone making it first, or a link that leads nowhere sitting at the name.
        await heldFolderHook?.()
        await calls.mkdirAt(parent, part, 0o777).catch((made: unknown) => {
          if (codeOf(made) !== 'EEXIST') throw made
        })
        try {
          // By its one name, links refused: the folder just made, or nothing.
          next = await calls.openAt(parent, part, folderFlags() | C.O_NOFOLLOW)
        } catch {
          // Something else took the name in between. Whatever it is, it is reached the confined way or not at all.
          next = await openBeneath(beneath, rootFd, prefix, folderFlags()).catch((reopened: unknown) => {
            // Still nothing to open: a link to nowhere is in the way of the folder.
            throw codeOf(reopened) === 'ENOENT' ? fail('mkdirat', 'ENOTDIR') : reopened
          })
        }
      }
      await calls.close(parent)
      parent = next
    }
    return parent
  } catch (error) {
    await calls.close(parent).catch(() => {})
    throw error
  }
}

/**
 * Remove the entry `name` from the held folder `parentFd`, and everything
 * below it when it is a folder. A link is removed as a link, wherever it
 * points and wherever in the tree it is: nothing is ever removed through one.
 * An entry already gone is not an error.
 */
export async function removeTree(calls: NativeCalls, parentFd: number, name: string): Promise<void> {
  let folder: number
  try {
    // Links refused: only a real folder is descended into.
    folder = await calls.openAt(parentFd, name, folderFlags() | C.O_NOFOLLOW)
  } catch (error) {
    const code = codeOf(error)
    if (code === 'ENOENT') return
    // Not a folder (a file, a link, something swapped in since it was looked at): removed as the one entry it is.
    if (code === 'ENOTDIR' || code === 'ELOOP' || code === 'EMLINK') return removeEntry(calls, parentFd, name)
    throw error
  }
  try {
    // A folder being filled while it is emptied takes another pass; an agent that keeps filling it does not get a loop.
    for (let pass = 0; ; pass++) {
      const entries = await calls.listFolder(folder)
      const subfolders: string[] = []
      // Every removal is waited for, a failed one included, before `folder` is closed below: one still
      // waiting its turn after the close would remove from whichever folder got the number next.
      await settleAll(
        entries.map(async (entry) => {
          const kind = entry.kind === 'unknown' ? await statName(calls, folder, entry.name).then((facts) => facts.kind, () => 'other' as const) : entry.kind
          if (kind === 'directory') subfolders.push(entry.name)
          else await removeEntry(calls, folder, entry.name)
        }),
      )
      for (const subfolder of subfolders) await removeTree(calls, folder, subfolder)
      try {
        await calls.unlinkAt(parentFd, name, { directory: true })
        return
      } catch (error) {
        const code = codeOf(error)
        if (code === 'ENOENT') return
        if (code !== 'ENOTEMPTY' || pass >= 3) throw error
      }
    }
  } finally {
    await calls.close(folder)
  }
}

async function removeEntry(calls: NativeCalls, parentFd: number, name: string): Promise<void> {
  try {
    await calls.unlinkAt(parentFd, name)
  } catch (error) {
    const code = codeOf(error)
    if (code === 'ENOENT') return
    // It was a file a moment ago and is a folder now: take it as one. (EPERM is how macOS says "that is a folder".)
    if (code === 'EISDIR' || code === 'EPERM') return removeTree(calls, parentFd, name)
    throw error
  }
}

export interface HeldWriteOptions {
  /** Applied when the file is created. An existing file keeps its own mode and owner, unless `forceMode`. */
  mode?: number
  /** Apply `mode` whatever the file had before. */
  forceMode?: boolean
  /** Flush the file and its folder to disk before returning. */
  fsync: boolean
  /** False publishes only when the name is free, including against another writer racing for it. */
  overwrite?: boolean
  /** A caller's lock, held around the publish and around a failed write's cleanup. Passing it turns on the check that the staged file is still this write's. */
  lock?: (fn: () => Promise<void>) => Promise<void>
  /** Called under `lock` just before the file is published; throwing refuses it. */
  beforePublish?: () => Promise<void>
}

/**
 * Write a file named `name` in the held folder `parentFd` so that a reader
 * sees the old file or the whole new one, never part of one: staged under a
 * temporary name in the same folder, then renamed over the name. A link at
 * the name is replaced, not written through. The same guarantees and options
 * as `writeFileAtomicStream`, which does this by path for the rest of the app.
 *
 * Returns the number of bytes written.
 */
export async function writeFileInFolder(
  calls: NativeCalls,
  parentFd: number,
  name: string,
  chunks: AsyncIterable<Buffer | string> | Iterable<Buffer | string>,
  options: HeldWriteOptions,
): Promise<number> {
  // An existing file lends its mode and owner to the one that replaces it. A link lends nothing: it is
  // replaced, and what it points at is not this file. Only "not there" is a create; any other failure to
  // look fails the write, because guessing "create" would quietly reset the file's permissions.
  let existing: FileFacts | undefined
  if (!options.forceMode) {
    try {
      // The file being replaced may itself have just been replaced by the agent's machine. Nothing of
      // this write is under way yet, so the look is simply made again.
      const facts = await onceMoreIfStale(() => statName(calls, parentFd, name))
      if (facts.kind !== 'link') existing = facts
    } catch (error) {
      if (codeOf(error) !== 'ENOENT') throw error
    }
  }
  const staged = tempNameFor(name)
  let stagedFacts: FileFacts | undefined
  let claimed = false
  let size = 0
  const { lock } = options
  try {
    // Exclusive, links refused: never a stray temp file reused, never a link at the temp name written through.
    const fd = await calls.openAt(parentFd, staged, C.O_WRONLY | C.O_CREAT | C.O_EXCL | C.O_NOFOLLOW, options.mode ?? 0o666)
    try {
      if (lock) stagedFacts = await fstatFacts(fd)
      size = await writeAll(fd, chunks)
      // Best-effort: object storage and permission-less mounts reject these, and a metadata tweak must
      // never fail the data write. Owner before mode: changing the owner can clear mode bits.
      if (options.forceMode) {
        await fchmod(fd, options.mode ?? 0o666).catch(() => {})
      } else if (existing) {
        await fchown(fd, existing.uid, existing.gid).catch(() => {})
        await fchmod(fd, existing.mode).catch(() => {})
      }
      if (options.fsync) await fsync(fd)
    } finally {
      await calls.close(fd)
    }
    const publish = async (): Promise<void> => {
      await options.beforePublish?.()
      if (stagedFacts) {
        // Publish only the file this write made, never what took its name since, a link included.
        const current = await statName(calls, parentFd, staged)
        if (current.kind !== 'file' || current.ino !== stagedFacts.ino || current.dev !== stagedFacts.dev) throw fail('renameat', 'ENOENT')
      }
      if (options.overwrite === false) {
        // Claim the name with an exclusive create (EEXIST when taken), then the rename replaces that empty
        // claim. No hard link, which some network storage refuses.
        await calls.close(await calls.openAt(parentFd, name, C.O_WRONLY | C.O_CREAT | C.O_EXCL | C.O_NOFOLLOW, 0o666))
        claimed = true
      }
      await calls.renameAt(parentFd, staged, parentFd, name)
    }
    await (lock ? lock(publish) : publish())
  } catch (error) {
    const removeStaged = async (): Promise<void> => {
      if (stagedFacts) {
        // Whatever was moved onto the temp name is not ours to remove.
        const left = await statName(calls, parentFd, staged).catch(() => null)
        if (!left || left.ino !== stagedFacts.ino || left.dev !== stagedFacts.dev) return
      }
      await calls.unlinkAt(parentFd, staged).catch(() => {})
    }
    await (lock ? lock(removeStaged).catch(() => {}) : removeStaged())
    // Remove the claim only while it is still the empty file this write made.
    if (claimed) {
      const claim = await statName(calls, parentFd, name).catch(() => null)
      if (claim?.kind === 'file' && claim.size === 0) await calls.unlinkAt(parentFd, name).catch(() => {})
    }
    throw error
  }
  // Best-effort, as it is by path: the rename is what matters, and not every filesystem can flush a folder.
  if (options.fsync) await fsync(parentFd).catch(() => {})
  return size
}

/**
 * Copy the file at `hostPath`, a path of this machine's own, to `name` in the
 * held folder `parentFd`, keeping its mode. Whatever is at the name is
 * replaced, never written through: an exclusive create refuses any existing
 * entry, link or file; that entry is removed and the create tried once more,
 * so a link planted in between is refused, not followed.
 */
export async function copyFileIntoFolder(calls: NativeCalls, parentFd: number, name: string, hostPath: string): Promise<void> {
  // One `copyFile` to the storage observer, named at the destination's create, as `fs.copyFile` is one call
  // for the opens, the reads and the writes it makes. So the source is opened and read here by the calls
  // that are not themselves counted.
  const source = await openHostFile(hostPath)
  try {
    const mode = (await fstatFacts(source, false)).mode
    const create = (): Promise<number> => calls.openAt(parentFd, name, C.O_WRONLY | C.O_CREAT | C.O_EXCL | C.O_NOFOLLOW, mode, 'copyFile')
    let destination: number
    try {
      destination = await create()
    } catch (error) {
      if (codeOf(error) !== 'EEXIST') throw error
      await calls.unlinkAt(parentFd, name)
      destination = await create()
    }
    try {
      const buffer = Buffer.allocUnsafe(COPY_CHUNK_BYTES)
      for (;;) {
        const bytesRead = await new Promise<number>((resolve, reject) =>
          fs.read(source, buffer, 0, buffer.length, null, (error, read) => (error ? reject(error) : resolve(read))),
        )
        if (bytesRead === 0) break
        await writeBuffer(destination, buffer.subarray(0, bytesRead), false)
      }
      // The create's mode is cut by the umask; the copy keeps the source's mode exactly.
      await fchmod(destination, mode).catch(() => {})
    } finally {
      await calls.close(destination)
    }
  } finally {
    await calls.close(source)
  }
}

/** Open a file of this machine's own by its path, to read. */
function openHostFile(hostPath: string): Promise<number> {
  return new Promise((resolve, reject) => fs.open(hostPath, C.O_RDONLY, (error, fd) => (error ? reject(error) : resolve(fd))))
}

const COPY_CHUNK_BYTES = 1 << 20
/** Small chunks (transcript lines) are gathered into writes of about this size, so a many-line file is not one call per line. */
const WRITE_BATCH_BYTES = 1 << 20

async function writeAll(fd: number, chunks: AsyncIterable<Buffer | string> | Iterable<Buffer | string>): Promise<number> {
  let batch: Buffer[] = []
  let batchSize = 0
  let total = 0
  const flush = async (): Promise<void> => {
    if (batchSize === 0) return
    const buffer = batch.length === 1 ? batch[0]! : Buffer.concat(batch)
    batch = []
    batchSize = 0
    await writeBuffer(fd, buffer)
  }
  for await (const chunk of chunks) {
    const buffer = typeof chunk === 'string' ? Buffer.from(chunk, 'utf-8') : chunk
    if (buffer.length === 0) continue
    batch.push(buffer)
    batchSize += buffer.length
    total += buffer.length
    if (batchSize >= WRITE_BATCH_BYTES) await flush()
  }
  await flush()
  return total
}

/** Write a whole buffer at the descriptor's position. The filesystem may take it in several pieces. */
export async function writeBuffer(fd: number, buffer: Buffer, counted = true): Promise<void> {
  const held = counted ? noteStorageCall('handle.write') : undefined
  if (held) await held
  let offset = 0
  while (offset < buffer.length) {
    offset += await new Promise<number>((resolve, reject) =>
      fs.write(fd, buffer, offset, buffer.length - offset, null, (error, written) => (error ? reject(error) : resolve(written))),
    )
  }
}

async function fstatFacts(fd: number, counted = true): Promise<FileFacts> {
  const held = counted ? noteStorageCall('handle.stat') : undefined
  if (held) await held
  return new Promise((resolve, reject) => fs.fstat(fd, (error, stat) => (error ? reject(error) : resolve(factsOf(stat)))))
}

function fchmod(fd: number, mode: number): Promise<void> {
  return new Promise((resolve, reject) => fs.fchmod(fd, mode, (error) => (error ? reject(error) : resolve())))
}

function fchown(fd: number, uid: number, gid: number): Promise<void> {
  return new Promise((resolve, reject) => fs.fchown(fd, uid, gid, (error) => (error ? reject(error) : resolve())))
}

async function fsync(fd: number): Promise<void> {
  const held = noteStorageCall('handle.sync')
  if (held) await held
  return new Promise((resolve, reject) => fs.fsync(fd, (error) => (error ? reject(error) : resolve())))
}
