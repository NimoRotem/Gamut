/**
 * Workspace file operations for an agent whose workspace is a directory on
 * this machine.
 *
 * A workspace path is resolved against the root and refused when it leaves
 * it (`..`, an absolute path). That check is on the path as text, and the
 * agent owns this directory: from inside its container it can plant a link
 * that leads anywhere on this machine, and swap one in while the host works.
 * So on macOS and Linux a read does not go by path at all. It is opened
 * beneath the workspace root, which this process holds open, by a call that
 * cannot land outside it (`@shared/lib/workspace-confinement`). A link that
 * stays inside the workspace is followed. One that leaves it is never read:
 * absent to `getDoc`, `stat` and `list`, whose callers already handle a
 * missing file, and `outside-workspace` to `read`, `open` and `readSized`,
 * whose callers asked for one file and are told no.
 *
 * Writes are held to the same rule, by the same means. The folder a file is
 * written, appended, made or deleted in is opened beneath the root and held;
 * the change is then made to one name inside it, so a link swapped in for
 * that folder afterwards redirects nothing. A link at a file's own name is
 * replaced by a write and removed by a delete, never written or deleted
 * through; an append goes through one only when it stays inside the workspace.
 *
 * Where those calls are not available (Windows, or a build whose native
 * calls did not load), operations go by path, and each one first checks
 * where its path really leads (`leadsOutside`). The answers are the ones
 * above. What this cannot stop is a link swapped in between the check and
 * the operation; the `confined` option adds a check of the opened handle for
 * the callers that reach across agents. A root opened with
 * `confinement: 'path'` is not checked at all: it is not an agent's
 * workspace and has its own link rule.
 *
 * Writes go through the same temp-file, fsync, rename core as every other
 * atomic write in the app: a crash never leaves a torn or empty file, a
 * reader (the container included) never sees a half-written one, and an
 * existing file keeps its mode and owner unless a mode is asked for. A
 * document (`putDoc`) is flushed to disk before the write returns; bulk
 * content (`write`: uploads, imports) is renamed into place whole but not
 * flushed, as it never was, because a flush per file is what makes a
 * thousand-file import slow.
 */
import * as fs from 'fs'
import * as path from 'path'
import { Readable } from 'stream'
import pLimit from 'p-limit'
import { isPathWithinDir } from '@shared/lib/utils/path-safety'
import { writeFileAtomicStream } from '@shared/lib/utils/file-storage'
import type { ByteRange, FileEntry, FileStat, OpenFile, StoreFileOps, WriteOptions } from './types'
import { readSized } from './read-sized'
import { WorkspaceFileError, normalizeWorkspacePath } from './workspace-path'
import {
  copyFileIntoFolder,
  FdFile,
  NativeCallError,
  onceMoreIfStale,
  OPEN,
  openBeneath,
  openFolder,
  removeTree,
  settleAll,
  statBeneath,
  statName,
  withFolder,
  withHeldRoot,
  workspaceConfinement,
  writeBuffer,
  writeFileInFolder,
  type Beneath,
  type FolderEntry,
  type ReadableFile,
  type RootInUse,
} from '@shared/lib/workspace-confinement'

/**
 * How many entries of a listing are looked at at a time, when the storage left their kind unsaid. Half of
 * what the native calls allow in flight, so a large listing does not hold every other operation back.
 */
const UNSAID_LOOKS_AT_A_TIME = 32

export interface LocalFileOpsDeps {
  getAgentWorkspaceDir: (slug: string) => string
}

export function createLocalFileOps(slug: string, deps: LocalFileOpsDeps): LocalFileOps {
  // Read at call time: tests and embedded deployments change the data dir in-process.
  return new LocalFileOps(() => deps.getAgentWorkspaceDir(slug))
}

type ErrnoLike = { code?: string }

export function errnoCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null ? (error as ErrnoLike).code : undefined
}

/** Translate a filesystem error into the contract's error, or rethrow it. */
export function fromFsError(error: unknown): never {
  switch (errnoCode(error)) {
    // A link that loops (ELOOP) resolves to nothing trustworthy: the same as nothing there.
    case 'ENOENT':
    case 'ENOTDIR':
    case 'ELOOP':
      throw new WorkspaceFileError('not-found')
    case 'EEXIST':
      throw new WorkspaceFileError('already-exists')
    case 'ENOTEMPTY':
      throw new WorkspaceFileError('not-empty')
    case 'EISDIR':
      throw new WorkspaceFileError('not-a-file')
    case 'ENAMETOOLONG':
      throw new WorkspaceFileError('invalid-path')
    case 'EACCES':
    case 'EPERM':
      throw new WorkspaceFileError('not-accessible')
    default:
      throw error
  }
}

/** A write's filesystem error: a file where a parent directory should be is `not-a-directory`; the rest as for reads. */
function fromWriteError(error: unknown): never {
  if (errnoCode(error) === 'ENOTDIR') throw new WorkspaceFileError('not-a-directory', 'A file is in the way')
  return fromFsError(error)
}

/**
 * Copy a file onto `to`, replacing whatever is there rather than writing
 * through it. A plain copy follows a link at the destination, and the agent
 * can plant one in the workspace from inside the container, so the copy
 * would land on the file the link points at. The exclusive create refuses
 * any existing entry, link or file; that entry is removed and the create
 * tried once more, so a link planted in between is refused, not followed.
 * In the common case, a fresh destination, this is the one copy it was.
 */
async function copyFileReplacing(from: string, to: string): Promise<void> {
  const exclusive = fs.constants.COPYFILE_EXCL
  try {
    await fs.promises.copyFile(from, to, exclusive)
  } catch (error) {
    if (errnoCode(error) !== 'EEXIST') throw error
    await fs.promises.unlink(to)
    await fs.promises.copyFile(from, to, exclusive)
  }
}

/** True for the errors that mean "nothing is there": absent, a file in a directory's place, a link loop. */
function isAbsence(error: unknown): boolean {
  const code = errnoCode(error)
  return code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP'
}

async function realpathOrNull(p: string): Promise<string | null> {
  try {
    return await fs.promises.realpath(p)
  } catch (error) {
    if (isAbsence(error)) return null
    return fromFsError(error)
  }
}

async function statOrNull(p: string): Promise<fs.Stats | null> {
  try {
    return await fs.promises.stat(p)
  } catch (error) {
    if (isAbsence(error)) return null
    return fromFsError(error)
  }
}

/**
 * A mode the caller asks for is applied whatever the file had before: the
 * rename transfers ownership to this process, and a preserved restrictive
 * mode would leave a file another uid (the container) can no longer read.
 * With no mode asked for, an existing file keeps its mode and owner.
 */
function atomicWriteOptions(options?: WriteOptions): { mode: number; forceMode: true } | undefined {
  return options?.mode === undefined ? undefined : { mode: options.mode, forceMode: true }
}

/** A host-relative path in workspace spelling: posix separators, `''` for the root. */
function toWorkspacePath(relative: string): string {
  return relative.split(path.sep).join('/')
}

/** The same bytes as a Buffer, without copying them. */
function asBuffer(bytes: Uint8Array): Buffer {
  return Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
}

/** The permission bits of a stat, the part a caller may keep or carry. */
function modeBits(stat: fs.Stats): number {
  return stat.mode & 0o777
}

/**
 * Appends in flight, by host path. The filesystem writes a large buffer in
 * several calls, so two appends to the same file at once would interleave
 * their bytes; an append waits for the one before it. Module level, not per
 * instance: every `LocalFileOps` over the same workspace shares the file.
 */
const appendsInFlight = new Map<string, Promise<void>>()

async function appendSerialized(abs: string, write: () => Promise<void>): Promise<void> {
  const previous = appendsInFlight.get(abs) ?? Promise.resolve()
  const run = previous.then(write, write)
  appendsInFlight.set(abs, run)
  try {
    await run
  } finally {
    if (appendsInFlight.get(abs) === run) appendsInFlight.delete(abs)
  }
}

/**
 * A file handle for reads at byte offsets. Each call is the one filesystem
 * call it names: `size` a stat of the handle, `readAt` positional reads until
 * the buffer is full or the file ends (a network filesystem may fill it in
 * several), `stream` a read stream over the handle, which closes the handle
 * when it ends or is destroyed. `close` after that is a no-op, as the
 * handle's own is.
 */
class LocalOpenFile implements OpenFile {
  constructor(private readonly handle: ReadableFile) {}

  async size(): Promise<number> {
    const stat = await this.handle.stat().catch(fromFsError)
    if (stat.isDirectory()) throw new WorkspaceFileError('not-a-file')
    return stat.size
  }

  async readAt(offset: number, length: number, signal?: AbortSignal): Promise<Uint8Array> {
    const buffer = Buffer.allocUnsafe(length)
    let filled = 0
    while (filled < length) {
      signal?.throwIfAborted()
      const { bytesRead } = await this.handle
        .read(buffer, filled, length - filled, offset + filled)
        .catch(fromFsError)
      if (bytesRead === 0) break
      filled += bytesRead
    }
    return buffer.subarray(0, filled)
  }

  stream(range?: { start: number; end?: number }, options?: { chunkBytes?: number }): ReadableStream<Uint8Array> {
    // The read stream's high-water mark is the size of each `read` it issues
    // (or what is left of the range). Node treats an undefined start, end or
    // highWaterMark as absent, so the optionals pass straight through — but a
    // hint of 0 would make every read ask for 0 bytes, which fs reports as
    // EOF (an empty stream, no error), and a fraction is rejected outright;
    // the hint is a size, so it is rounded up to a whole byte at least.
    const chunkBytes = options?.chunkBytes
    const source = this.handle.createReadStream({
      start: range?.start,
      end: range?.end,
      highWaterMark: chunkBytes === undefined ? undefined : Math.max(1, Math.ceil(chunkBytes)),
    })
    return Readable.toWeb(source) as ReadableStream<Uint8Array>
  }

  close(): Promise<void> {
    return this.handle.close()
  }
}

/** Create the directories a path is written under. A file in the way is `not-a-directory`. */
async function ensureDirectory(dir: string): Promise<void> {
  try {
    await fs.promises.mkdir(dir, { recursive: true })
  } catch (error) {
    if (errnoCode(error) === 'EEXIST' || errnoCode(error) === 'ENOTDIR') {
      throw new WorkspaceFileError('not-a-directory', 'A file is in the way')
    }
    return fromFsError(error)
  }
}

/** The code of a confined call's failure. `EXDEV` is "this path leaves the workspace", on every platform. */
function nativeCode(error: unknown): string | undefined {
  return error instanceof NativeCallError ? error.code : errnoCode(error)
}

/** A confined call that found nothing: absent, a file in a directory's place, a link loop. */
/**
 * How many times `resolve` opens a name whose file keeps losing its location
 * between the open and the question (see `resolveConfined`). Each look is two
 * short calls, and three in a row landing on a replacement is a file being
 * rewritten without pause.
 */
const RESOLVE_LOOKS = 3

function isNativeAbsence(error: unknown): boolean {
  const code = nativeCode(error)
  return code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP'
}

/** A confined write's failure: a file where a folder should be is `not-a-directory`, a pipe is `not-a-file`; the rest as for reads. */
function fromConfinedWriteError(error: unknown): never {
  if (error instanceof WorkspaceFileError) throw error
  const code = nativeCode(error)
  if (code === 'ENOTDIR') throw new WorkspaceFileError('not-a-directory', 'A file is in the way')
  // A named pipe with no reader: not a file to write to.
  if (code === 'ENXIO') throw new WorkspaceFileError('not-a-file')
  return fromConfinedError(error)
}

function fstatOf(fd: number): Promise<fs.Stats> {
  return new Promise((resolve, reject) => fs.fstat(fd, (error, stat) => (error ? reject(error) : resolve(stat))))
}

/** The folder part and the name part of a workspace path that is not the root. `''` is the root folder. */
function splitWorkspacePath(rel: string): { dir: string; name: string } {
  const dir = path.posix.dirname(rel)
  return { dir: dir === '.' ? '' : dir, name: path.posix.basename(rel) }
}

/** A confined call's failure as the contract's error: a path that leaves the workspace is `outside-workspace`, the rest as for any filesystem call. */
function fromConfinedError(error: unknown): never {
  if (error instanceof WorkspaceFileError) throw error
  const code = nativeCode(error)
  if (code === 'EXDEV') throw new WorkspaceFileError('outside-workspace')
  // What the kernels say to opening a socket (and a pipe with no reader, for a write): there is no file here to open.
  if (code === 'EOPNOTSUPP' || code === 'ENOTSUP' || code === 'ENXIO') throw new WorkspaceFileError('not-a-file')
  return fromFsError(error)
}

export interface LocalFileOpsOptions {
  /**
   * `auto` (the default) confines every operation beneath the root wherever
   * this machine can. `path` keeps them on plain path calls, for a root that
   * is not an agent's workspace and has its own link rules: a folder a person
   * picked as a drive.
   */
  confinement?: 'auto' | 'path'
}

/** A filesystem write's options: the shared ones and the hooks only a host path has. */
export interface LocalWriteOptions extends WriteOptions {
  /** A lock held around the final publish and a failed write's cleanup, not while content is written. It also turns on the check that the staged file is still this write's. */
  lock?: (fn: () => Promise<void>) => Promise<void>
  /** Called under `lock` just before the destination is published; throwing refuses it. */
  beforePublish?: (destination: string) => Promise<void>
}

export class LocalFileOps implements StoreFileOps {
  /** The root's real location, kept for `resolve`: the same string for the life of the workspace. */
  private realRootCache: { root: string; real: string } | null = null

  constructor(
    private readonly rootDir: () => string,
    private readonly options: LocalFileOpsOptions = {},
  ) {}

  /** The confined calls, when this machine has them and this root uses them; null means "go by path". */
  private async beneath(): Promise<Beneath | null> {
    if (this.options.confinement === 'path') return null
    const state = await workspaceConfinement()
    return state.calls ? { tier: state.tier, calls: state.calls, shortcuts: state.shortcuts } : null
  }

  /** True when this root goes by path and each operation is to check where its path really leads first. */
  private async checksLinksByPath(): Promise<boolean> {
    if (this.options.confinement === 'path') return false
    const state = await workspaceConfinement()
    return state.tier === 'path' && state.checksLinks
  }

  /** Whether a real location is inside the workspace's real root. A miss looks the root up once more, so a root replaced under the cache is not taken for an escape. */
  private async insideRealRoot(root: string, real: string): Promise<boolean> {
    const cached = await this.realRoot(root)
    if (cached && isPathWithinDir(cached, real)) return true
    const fresh = await this.realRoot(root, true)
    return fresh !== null && isPathWithinDir(fresh, real)
  }

  /**
   * By path: does this path really lead out of the workspace? Its real
   * location is asked for; when the path is not there yet, that of the
   * nearest folder that is, since whatever is made below a linked folder is
   * made where the link points. A link to nowhere is followed by hand, for
   * the same reason: a file created at its name is created at its target.
   *
   * A check, not a guarantee: the agent can swap a link in after it. The
   * confined tiers exist to close that; this is what a machine without them
   * can do.
   */
  private async leadsOutside(abs: string, root: string, linksFollowed = 0): Promise<boolean> {
    // A workspace with no folder yet has nothing in it, so no link either.
    if ((await this.realRoot(root)) === null) return false
    let existing = abs
    for (;;) {
      const real = await realpathOrNull(existing)
      if (real !== null) return !(await this.insideRealRoot(root, real))
      const target = await fs.promises.readlink(existing).catch(() => null)
      if (target !== null) {
        // More links to nowhere in a row than any honest workspace has.
        if (linksFollowed >= 8) return true
        const folder = (await realpathOrNull(path.dirname(existing))) ?? path.dirname(existing)
        return this.leadsOutside(path.resolve(folder, target), root, linksFollowed + 1)
      }
      const parent = path.dirname(existing)
      if (parent === existing) return true
      existing = parent
    }
  }

  /** By path, for an operation on what a path leads to: refused when that is outside the workspace. */
  private async entryLeadsOutside(abs: string, root: string): Promise<boolean> {
    return (await this.checksLinksByPath()) && this.leadsOutside(abs, root)
  }

  /**
   * By path, for an operation on one name in a folder (a write, a delete, a
   * copy in): the folder is what must be inside. The name itself may be a
   * link, which those operations replace or remove and never go through. A
   * name directly under the root needs no look: the root is not the agent's
   * to replace.
   */
  private async folderLeadsOutside(abs: string, root: string): Promise<boolean> {
    const folder = path.dirname(abs)
    if (folder === root) return false
    return (await this.checksLinksByPath()) && this.leadsOutside(folder, root)
  }

  /**
   * Run a confined call under the held workspace root. A workspace with no
   * folder yet has nothing in it: that is the same `ENOENT` as a missing file,
   * so each caller treats the two alike.
   *
   * `run` is made once more when network storage calls what it opened stale
   * (see `onceMoreIfStale`), so it must be safe to make twice and must do
   * every look at what it opens inside itself, not after it returns.
   */
  private inRoot<T>(root: string, run: (held: RootInUse) => Promise<T>): Promise<T> {
    return onceMoreIfStale(() =>
      withHeldRoot(
        root,
        run,
        () => {
          throw new NativeCallError('open', 'ENOENT', 0)
        },
        isNativeAbsence,
      ),
    )
  }

  /**
   * `inRoot` for a write: a workspace with no folder yet gets one. The root is
   * this app's own to make, and it does not exist until the first write.
   * `retryable` says whether a miss may be run again against a root made
   * anew, or a run that storage called stale made once more; false once a
   * write has started consuming its source.
   */
  private inRootForWrite<T>(root: string, run: (held: RootInUse) => Promise<T>, retryable: () => boolean = () => true): Promise<T> {
    const isAbsence = (error: unknown): boolean => retryable() && isNativeAbsence(error)
    return onceMoreIfStale(
      () =>
        withHeldRoot(
          root,
          run,
          async () => {
            await ensureDirectory(root)
            return withHeldRoot(
              root,
              run,
              () => {
                throw new NativeCallError('open', 'ENOENT', 0)
              },
              isAbsence,
            )
          },
          isAbsence,
        ),
      retryable,
    )
  }

  /**
   * Write a file beneath the workspace root: its folder is opened (and made,
   * unless the caller forbids it) beneath the root and held, and the file is
   * staged and published inside that held folder. Returns the bytes written.
   */
  private async writeConfined(
    beneath: Beneath,
    workspacePath: string,
    chunks: AsyncIterable<Buffer | string> | Iterable<Buffer | string>,
    options: { flush: boolean; write?: LocalWriteOptions },
  ): Promise<number> {
    const { rel, abs, root } = this.absolute(workspacePath)
    if (rel === '') throw new WorkspaceFileError('invalid-path', 'The workspace root is not a file')
    const { calls } = beneath
    const { dir, name } = splitWorkspacePath(rel)
    const write = options.write
    if (write?.exactRoot) {
      // The root is ours, so this is a look at our own path: a root that now resolves elsewhere is gone.
      const canonical = await fs.promises.realpath(root).catch(fromFsError)
      if (canonical !== root) throw new WorkspaceFileError('not-found')
    }
    let started = false
    return this.inRootForWrite(
      root,
      (held) =>
        withFolder(beneath, held.fd, dir, { create: !write?.existingParent }, (folder) => {
          started = true
          const beforePublish = write?.beforePublish
          return writeFileInFolder(calls, folder, name, chunks, {
            ...atomicWriteOptions(write),
            fsync: options.flush,
            overwrite: write?.overwrite,
            lock: write?.lock,
            beforePublish: beforePublish
              ? async () => {
                  // The hook is told where the file is on this machine: the root's real location and the path under it.
                  const realRoot = await held.realPath(calls.pathOf).catch(() => root)
                  await beforePublish(rel === '' ? abs : path.join(realRoot, ...rel.split('/')))
                }
              : undefined,
          })
        }),
      () => !started,
    )
  }

  /**
   * Open a file for reading, beneath the workspace root. Every confined read
   * of contents goes through here and reads from what it returns, never from
   * the path again. Non-blocking, so a named pipe the agent left at the path
   * does not hang the open. What was opened may be a directory: each reader
   * refuses one at its first use, as a read of a path does.
   */
  private async openToRead(beneath: Beneath, workspacePath: string, countAs?: 'readFile'): Promise<FdFile> {
    const { rel, root } = this.absolute(workspacePath)
    if (rel === '') throw new WorkspaceFileError('not-a-file')
    // The look is made under the root with the open, so both are made again together if storage calls
    // the file stale: a look at a handle is where that shows.
    const { fd, stat } = await this.inRoot(root, async (held) => {
      const fd = await openBeneath(beneath, held.fd, rel, OPEN.O_RDONLY | OPEN.O_NONBLOCK, undefined, countAs)
      try {
        return { fd, stat: await fstatOf(fd) }
      } catch (error) {
        await beneath.calls.close(fd).catch(() => {})
        throw error
      }
    })
    // Only a file or a directory is handed on. The agent can leave other things at a path: a named pipe,
    // a socket, and, where its container may make them, a device node that stands for a disk of this
    // machine. Nothing is ever read from one of those. (The look costs nothing: the open brought it.)
    if (!stat.isFile() && !stat.isDirectory()) {
      await beneath.calls.close(fd).catch(() => {})
      throw new WorkspaceFileError('not-a-file')
    }
    return new FdFile(fd, stat)
  }

  /** Resolve a workspace path lexically and check it stays under the root. */
  private absolute(workspacePath: string): { rel: string; abs: string; root: string } {
    const rel = normalizeWorkspacePath(workspacePath)
    const root = path.resolve(this.rootDir())
    const abs = rel === '' ? root : path.resolve(root, ...rel.split('/'))
    if (!isPathWithinDir(root, abs)) throw new WorkspaceFileError('outside-workspace')
    return { rel, abs, root }
  }

  /** A path to write at: any workspace path but the root. */
  private forWrite(workspacePath: string): { rel: string; abs: string } {
    const { rel, abs } = this.absolute(workspacePath)
    if (rel === '') throw new WorkspaceFileError('invalid-path', 'The workspace root is not a file')
    return { rel, abs }
  }

  /** Canonical destination parents are checked before creating each child. */
  private async confinedDestination(workspacePath: string, existingParent = false, exactRoot = false): Promise<{ rel: string; abs: string; root: string }> {
    const { rel, root } = this.absolute(workspacePath)
    if (!rel) throw new WorkspaceFileError('invalid-path')
    const canonicalRoot = await fs.promises.realpath(root).catch(fromFsError)
    if (exactRoot && canonicalRoot !== root) throw new WorkspaceFileError('not-found')
    let parent = canonicalRoot
    for (const segment of path.posix.dirname(rel).split('/').filter((part) => part !== '.')) {
      const candidate = path.join(parent, segment)
      if (!existingParent) await fs.promises.mkdir(candidate).catch((error) => { if (errnoCode(error) !== 'EEXIST') throw error })
      parent = await fs.promises.realpath(candidate).catch(fromFsError)
      if (!isPathWithinDir(canonicalRoot, parent)) throw new WorkspaceFileError('outside-workspace')
    }
    return { rel, abs: path.join(parent, path.posix.basename(rel)), root: canonicalRoot }
  }

  private async assertConfinedHandle(handle: fs.promises.FileHandle, location: string, root: string): Promise<void> {
    // Linux proves the opened inode's location. Other supported hosts additionally
    // compare the open inode with the canonical pathname before any bytes are read.
    const opened = await fs.promises.realpath(process.platform === 'linux' ? `/proc/self/fd/${handle.fd}` : location)
    if (!isPathWithinDir(root, opened) || opened === root) throw new WorkspaceFileError('outside-workspace')
    const stats = await handle.stat()
    if (!stats.isFile()) throw new WorkspaceFileError('not-a-file')
    if (process.platform !== 'linux') {
      const current = await fs.promises.stat(opened)
      if (stats.ino !== current.ino || stats.dev !== current.dev) throw new WorkspaceFileError('outside-workspace')
    }
  }

  /**
   * Run a write, creating the target's parent directories only when the
   * write finds them missing: the common case, the parent in place, costs
   * the write alone, as the plain writes did. The attempt must not have
   * consumed its source when it fails to open the target, which the atomic
   * writer and a rename guarantee.
   */
  private async writing<T>(abs: string, attempt: () => Promise<T>): Promise<T> {
    try {
      return await attempt()
    } catch (error) {
      if (errnoCode(error) !== 'ENOENT') throw error
      await ensureDirectory(path.dirname(abs))
      return attempt()
    }
  }

  /** The root's real location, resolved once per root path; null while the root does not exist. */
  private async realRoot(root: string, refresh = false): Promise<string | null> {
    if (!refresh && this.realRootCache?.root === root) return this.realRootCache.real
    const real = await realpathOrNull(root)
    this.realRootCache = real ? { root, real } : null
    return real
  }

  async resolve(workspacePath: string): Promise<string | null> {
    const beneath = await this.beneath()
    if (beneath) {
      try {
        return await this.resolveConfined(beneath, workspacePath)
      } catch (error) {
        // The kernel cannot say where an open file is (Linux without `/proc`), or the file cannot be
        // opened to ask (macOS, a file this process may not read). The answer by path is as good here:
        // `resolve` only reports a location, and whatever is done with it next is confined on its own.
        const code = nativeCode(error)
        if (code !== 'ENOSYS' && code !== 'EACCES') throw error
      }
    }
    return this.resolveByPath(workspacePath)
  }

  /** Where a path really is, from the kernel: open it beneath the root, then ask where what was opened is. */
  private async resolveConfined(beneath: Beneath, workspacePath: string): Promise<string | null> {
    const { rel, root } = this.absolute(workspacePath)
    const { calls } = beneath
    try {
      return await this.inRoot(root, async (held) => {
        if (rel === '') return ''
        for (let look = 1; ; look++) {
          const fd = await openBeneath(beneath, held.fd, rel, calls.LOOK_ONLY, undefined, 'realpath')
          try {
            // Both are waited for before `fd` is closed below, also when one of them fails.
            const [real, realRoot] = await settleAll([calls.pathOf(fd), held.realPath(calls.pathOf)])
            // Opened beneath the root, so it is inside it; a location that says otherwise is not believed.
            if (!isPathWithinDir(realRoot, real)) throw new WorkspaceFileError('outside-workspace')
            return toWorkspacePath(path.relative(realRoot, real))
          } catch (error) {
            // It was there to open and is nowhere a moment later: replaced or removed in between. A save
            // replaces a file by renaming a new one over it, which leaves the old one open here and without
            // a location, while the name still leads to a file. So the name is looked at again. A file that
            // was removed fails the next open instead, and one replaced on every look is reported absent.
            if (!isNativeAbsence(error) || look >= RESOLVE_LOOKS) throw error
          } finally {
            await calls.close(fd)
          }
        }
      })
    } catch (error) {
      if (isNativeAbsence(error)) return null
      const code = nativeCode(error)
      if (code === 'ENOSYS' || code === 'EACCES') throw error
      return fromConfinedError(error)
    }
  }

  private async resolveByPath(workspacePath: string): Promise<string | null> {
    const { abs, root } = this.absolute(workspacePath)
    const cachedRoot = await this.realRoot(root)
    if (!cachedRoot) return null
    // An absent path still leads somewhere: through its nearest existing
    // ancestor. A link swapped in for a directory (the agent's transcripts
    // directory, say) escapes for every name below it, present or not, so
    // the ancestor is what is checked when the path itself is not there.
    let existing = abs
    let real = await realpathOrNull(existing)
    while (!real) {
      const parent = path.dirname(existing)
      if (parent === existing) return null
      existing = parent
      if (!isPathWithinDir(root, existing)) return null
      real = await realpathOrNull(existing)
    }
    // A miss re-resolves the root once, so a root replaced underneath the
    // cache is not mistaken for an escape; a miss against the fresh root is one.
    let realRoot = cachedRoot
    if (!isPathWithinDir(realRoot, real)) {
      const fresh = await this.realRoot(root, true)
      if (!fresh || !isPathWithinDir(fresh, real)) throw new WorkspaceFileError('outside-workspace')
      realRoot = fresh
    }
    if (existing !== abs) return null
    return toWorkspacePath(path.relative(realRoot, real))
  }

  /**
   * Copy several files from this machine into one workspace folder, making
   * the folder if it is not there. For a bulk import: the folder is found
   * once and every file lands in it, where a `copyHostFile` per file would
   * find it again each time. Each `name` is one name in that folder.
   */
  async copyHostFiles(workspaceDir: string, entries: ReadonlyArray<{ hostPath: string; name: string }>, options: { concurrency?: number } = {}): Promise<void> {
    for (const { name } of entries) {
      if (name === '' || name === '.' || name === '..' || name.includes('/')) throw new WorkspaceFileError('invalid-path')
    }
    const { rel, root } = this.absolute(workspaceDir)
    const inTurn = pLimit(options.concurrency ?? 8)
    const beneath = await this.beneath()
    if (!beneath) {
      await this.mkdir(workspaceDir)
      await Promise.all(entries.map(({ hostPath, name }) => inTurn(() => this.copyHostFile(hostPath, rel === '' ? name : `${rel}/${name}`))))
      return
    }
    await this.inRootForWrite(root, (held) =>
      withFolder(beneath, held.fd, rel, { create: true }, async (folder) => {
        // After one copy fails, those still waiting their turn are not started, and those under way are
        // waited for before `folder` is closed: a copy made after the close would create its file in
        // whichever folder got the number next.
        let failed = false
        await settleAll(
          entries.map(({ hostPath, name }) =>
            inTurn(async () => {
              if (failed) return
              try {
                await copyFileIntoFolder(beneath.calls, folder, name, hostPath)
              } catch (error) {
                failed = true
                throw error
              }
            }),
          ),
        )
      }),
    ).catch((error: unknown) => {
      if (nativeCode(error) === 'EEXIST') throw new WorkspaceFileError('not-a-directory', 'A file is in the way')
      return fromConfinedWriteError(error)
    })
  }

  /**
   * Copy a file from this machine into the workspace in one filesystem copy,
   * keeping its mode. Not part of `StoreFileOps`: the source is a host path, which
   * only a workspace on this machine can reach directly. A bulk import (a
   * folder upload, a skillset install, a template checkout) uses it instead
   * of streaming each file through `write`; the caller creates the
   * directories, as the plain copy it replaces did once per directory rather
   * than once per file.
   */
  async copyHostFile(hostPath: string, workspacePath: string): Promise<void> {
    const { rel, abs } = this.absolute(workspacePath)
    if (rel === '') throw new WorkspaceFileError('invalid-path', 'The workspace root is not a file')
    const beneath = await this.beneath()
    if (beneath) {
      const { root } = this.absolute(workspacePath)
      const { dir, name } = splitWorkspacePath(rel)
      // The caller made the folder; the copy lands in it, held, and only inside the workspace.
      await this.inRoot(root, (held) =>
        withFolder(beneath, held.fd, dir, { create: false }, (folder) => copyFileIntoFolder(beneath.calls, folder, name, hostPath)),
      ).catch(fromConfinedWriteError)
      return
    }
    if (await this.folderLeadsOutside(abs, this.absolute(workspacePath).root)) throw new WorkspaceFileError('outside-workspace')
    await copyFileReplacing(hostPath, abs).catch(fromWriteError)
  }

  async list(dir: string): Promise<FileEntry[]> {
    const beneath = await this.beneath()
    if (beneath) return this.listConfined(beneath, dir)
    const { rel, abs, root } = this.absolute(dir)
    // A directory that leads out of the workspace is not listed: to the caller, it is not there.
    if (await this.entryLeadsOutside(abs, root)) throw new WorkspaceFileError('not-found')
    let dirents: fs.Dirent[]
    try {
      dirents = await fs.promises.readdir(abs, { withFileTypes: true })
    } catch (error) {
      // The root exists by definition; it is empty until the first write.
      if (rel === '' && isAbsence(error)) return []
      if (errnoCode(error) === 'ENOTDIR') throw new WorkspaceFileError('not-a-directory')
      return fromFsError(error)
    }
    return dirents
      .filter((entry) => !entry.isSymbolicLink() && (entry.isDirectory() || entry.isFile()))
      .map((entry) => ({
        name: entry.name,
        path: rel === '' ? entry.name : `${rel}/${entry.name}`,
        kind: entry.isDirectory() ? ('directory' as const) : ('file' as const),
      }))
  }

  /** A directory's entries, read from the directory opened beneath the root: a link swapped in for it afterwards changes nothing. */
  private async listConfined(beneath: Beneath, dir: string): Promise<FileEntry[]> {
    const { rel } = this.absolute(dir)
    return (await this.folderEntries(beneath, dir, true))
      .filter((entry) => entry.kind === 'file' || entry.kind === 'directory')
      .map((entry) => ({
        name: entry.name,
        path: rel === '' ? entry.name : `${rel}/${entry.name}`,
        kind: entry.kind as 'file' | 'directory',
      }))
  }

  /**
   * What the storage says is in a directory. With `lookAtUnsaid`, an entry whose kind the storage left
   * unsaid is looked at, in the held directory; without, it keeps the kind `unknown`.
   */
  private async folderEntries(beneath: Beneath, dir: string, lookAtUnsaid: boolean): Promise<FolderEntry[]> {
    const { rel, root } = this.absolute(dir)
    const { calls } = beneath
    try {
      return await this.inRoot(root, async (held) => {
        const folder = await openBeneath(beneath, held.fd, rel, OPEN.O_RDONLY | OPEN.O_DIRECTORY, undefined, 'readdir')
        try {
          const listed = await calls.listFolder(folder)
          if (!lookAtUnsaid) return listed
          // Several at a time: on network storage each look is a round trip, and storage that leaves every
          // kind unsaid makes a listing as many round trips as the directory has entries. All of them have
          // answered before `folder` is closed below: a look never rejects.
          const inTurn = pLimit(UNSAID_LOOKS_AT_A_TIME)
          await Promise.all(
            listed
              .filter((entry) => entry.kind === 'unknown')
              .map((entry) =>
                inTurn(async () => {
                  entry.kind = await statName(calls, folder, entry.name).then((facts) => facts.kind, () => 'other' as const)
                }),
              ),
          )
          return listed
        } finally {
          await calls.close(folder)
        }
      })
    } catch (error) {
      // The root exists by definition; it is empty until the first write.
      if (rel === '' && isNativeAbsence(error)) return []
      const code = nativeCode(error)
      if (code === 'ENOTDIR') throw new WorkspaceFileError('not-a-directory')
      // A directory that leads out of the workspace is not listed: to the caller, it is not there.
      if (code === 'EXDEV') throw new WorkspaceFileError('not-found')
      return fromFsError(error)
    }
  }

  /**
   * The names in a directory that are regular files, or whose kind the storage does not say. Network
   * storage can leave the kind of nearly every entry unsaid, and `list` then looks at each of those: one
   * look per entry, for a directory of tens of thousands. This asks for none. It is for a caller that
   * looks at each file it takes in anyway, and so loses nothing by a name that turns out to be a link or
   * a directory. A name whose kind the storage did say is here only when it is a regular file.
   */
  async listPossibleFileNames(dir: string): Promise<string[]> {
    const beneath = await this.beneath()
    if (!beneath) return (await this.list(dir)).filter((entry) => entry.kind === 'file').map((entry) => entry.name)
    return (await this.folderEntries(beneath, dir, false))
      .filter((entry) => entry.kind === 'file' || entry.kind === 'unknown')
      .map((entry) => entry.name)
  }

  async stat(workspacePath: string): Promise<FileStat | null> {
    const beneath = await this.beneath()
    if (beneath) return this.statConfined(beneath, workspacePath)
    const { rel, abs, root } = this.absolute(workspacePath)
    if (await this.entryLeadsOutside(abs, root)) return null
    const stat = await statOrNull(abs)
    if (!stat) return rel === '' ? { kind: 'directory', size: 0, mtimeMs: 0 } : null
    const mode = modeBits(stat)
    const birthtimeMs = stat.birthtimeMs
    if (stat.isDirectory()) return { kind: 'directory', size: stat.size, mtimeMs: stat.mtimeMs, mode, birthtimeMs }
    if (stat.isFile()) return { kind: 'file', size: stat.size, mtimeMs: stat.mtimeMs, mode, birthtimeMs }
    return null
  }

  private async statConfined(beneath: Beneath, workspacePath: string): Promise<FileStat | null> {
    const { rel, root } = this.absolute(workspacePath)
    let facts
    try {
      facts = await this.inRoot(root, (held) => statBeneath(beneath, held.fd, rel))
    } catch (error) {
      // Absent, or leading out of the workspace: nothing here for the caller either way.
      if (!isNativeAbsence(error) && nativeCode(error) !== 'EXDEV') return fromFsError(error)
      return rel === '' ? { kind: 'directory', size: 0, mtimeMs: 0 } : null
    }
    if (facts.kind !== 'file' && facts.kind !== 'directory') return null
    return { kind: facts.kind, size: facts.size, mtimeMs: facts.mtimeMs, mode: facts.mode, birthtimeMs: facts.birthtimeMs }
  }

  async open(workspacePath: string, options?: { confined?: boolean }): Promise<OpenFile> {
    const beneath = await this.beneath()
    // Every confined open is what `confined` asks for; the option changes nothing here.
    if (beneath) return new LocalOpenFile(await this.openToRead(beneath, workspacePath).catch(fromConfinedError))
    const { rel, abs, root } = this.absolute(workspacePath)
    if (rel === '') throw new WorkspaceFileError('not-a-file')
    if (!options?.confined && !(await this.checksLinksByPath())) {
      return new LocalOpenFile(await fs.promises.open(abs, 'r').catch(fromFsError))
    }
    const canonicalRoot = await fs.promises.realpath(root).catch(fromFsError)
    const canonicalPath = await fs.promises.realpath(abs).catch(fromFsError)
    if (!isPathWithinDir(canonicalRoot, canonicalPath)) throw new WorkspaceFileError('outside-workspace')
    const stats = await fs.promises.stat(canonicalPath).catch(fromFsError)
    if (!stats.isFile()) throw new WorkspaceFileError('not-a-file')
    const handle = await fs.promises.open(canonicalPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK).catch(fromFsError)
    try {
      await this.assertConfinedHandle(handle, canonicalPath, canonicalRoot)
      return new LocalOpenFile(handle)
    } catch (error) {
      await handle.close().catch(() => {})
      throw error
    }
  }

  readSized(workspacePath: string, options?: { confined?: boolean; range?: ByteRange }): Promise<{ size: number; stream: ReadableStream<Uint8Array> }> {
    return readSized(this.open(workspacePath, options), options?.range)
  }

  async read(workspacePath: string, range?: ByteRange): Promise<ReadableStream<Uint8Array>> {
    const beneath = await this.beneath()
    if (beneath) {
      const file = await this.openToRead(beneath, workspacePath).catch(fromConfinedError)
      let size: number
      try {
        // The open and this look are the one visit to the storage that a `stat` of the path was.
        const stat = await file.stat({ counted: false }).catch(fromFsError)
        if (!stat.isFile()) throw new WorkspaceFileError('not-a-file')
        if (range && (range.start < 0 || range.end < range.start || range.end >= stat.size)) {
          throw new WorkspaceFileError('invalid-path', 'Byte range out of bounds')
        }
        size = stat.size
      } catch (error) {
        await file.close().catch(() => {})
        throw error
      }
      // Bounded by the size just seen, so the stream ends at the last byte without one more read to find
      // the end. The stream owns the file from here and closes it when it ends or is cancelled.
      const bounds = range ? { start: range.start, end: range.end } : size > 0 ? { start: 0, end: size - 1 } : undefined
      return Readable.toWeb(file.createReadStream(bounds)) as ReadableStream<Uint8Array>
    }
    const { abs, root } = this.absolute(workspacePath)
    if (await this.entryLeadsOutside(abs, root)) throw new WorkspaceFileError('outside-workspace')
    const stat = await fs.promises.stat(abs).catch(fromFsError)
    if (!stat.isFile()) throw new WorkspaceFileError('not-a-file')
    if (range && (range.start < 0 || range.end < range.start || range.end >= stat.size)) {
      throw new WorkspaceFileError('invalid-path', 'Byte range out of bounds')
    }
    const source = fs.createReadStream(abs, range ? { start: range.start, end: range.end } : undefined)
    return Readable.toWeb(source) as ReadableStream<Uint8Array>
  }

  async getDoc(workspacePath: string): Promise<Uint8Array | null> {
    const beneath = await this.beneath()
    if (beneath) {
      let file: FdFile
      try {
        // One storage call to an observer, as `fs.readFile` of a path is: the open, and the read that follows it.
        file = await this.openToRead(beneath, workspacePath, 'readFile')
      } catch (error) {
        // Absent, or leading out of the workspace: nothing here for the caller either way.
        if (isNativeAbsence(error) || nativeCode(error) === 'EXDEV') return null
        return fromConfinedError(error)
      }
      try {
        // The Buffer itself: a copy into a plain Uint8Array would double the
        // memory of every document read.
        return await file.readFile({ counted: false })
      } catch (error) {
        // A named pipe or a device: the open does not wait for it, and there is nothing to read as a document.
        if (errnoCode(error) === 'ENXIO') throw new WorkspaceFileError('not-a-file')
        return fromFsError(error)
      } finally {
        await file.close().catch(() => {})
      }
    }
    const { abs, root } = this.absolute(workspacePath)
    // Leading out of the workspace: nothing here for the caller, as when it is absent.
    if (await this.entryLeadsOutside(abs, root)) return null
    try {
      // The Buffer itself: a copy into a plain Uint8Array would double the
      // memory of every document read.
      return await fs.promises.readFile(abs)
    } catch (error) {
      if (isAbsence(error)) return null
      return fromFsError(error)
    }
  }

  async putDoc(workspacePath: string, bytes: Uint8Array | string, options?: WriteOptions): Promise<void> {
    const beneath = await this.beneath()
    if (beneath) {
      const data = typeof bytes === 'string' ? Buffer.from(bytes, 'utf-8') : asBuffer(bytes)
      // A document is flushed to disk before the write returns.
      await this.writeConfined(beneath, workspacePath, [data], { flush: true, write: options }).catch(fromConfinedWriteError)
      return
    }
    if (options?.confined || options?.overwrite === false) {
      await this.write(workspacePath, typeof bytes === 'string' ? Buffer.from(bytes) : bytes, { ...options, flush: true })
      return
    }
    const { abs } = this.forWrite(workspacePath)
    if (await this.folderLeadsOutside(abs, this.absolute(workspacePath).root)) throw new WorkspaceFileError('outside-workspace')
    const data = typeof bytes === 'string' ? Buffer.from(bytes, 'utf-8') : asBuffer(bytes)
    await this.writing(abs, () => writeFileAtomicStream(abs, [data], atomicWriteOptions(options))).catch(fromWriteError)
  }

  async write(
    workspacePath: string,
    body: ReadableStream<Uint8Array> | Uint8Array,
    options?: LocalWriteOptions,
  ): Promise<{ size: number }> {
    const beneath = await this.beneath()
    if (beneath) return this.writeBodyConfined(beneath, workspacePath, body, options)
    let target: { rel: string; abs: string; root?: string }
    try {
      target = options?.confined ? await this.confinedDestination(workspacePath, options.existingParent, options.exactRoot) : this.forWrite(workspacePath)
      if (!options?.confined && (await this.folderLeadsOutside(target.abs, this.absolute(workspacePath).root))) {
        throw new WorkspaceFileError('outside-workspace')
      }
    } catch (error) {
      // The caller may already hold the source open; a refused destination
      // must not leave it dangling.
      if (!(body instanceof Uint8Array)) await body.cancel().catch(() => {})
      throw error
    }
    const source = body instanceof Uint8Array
      ? null
      : Readable.fromWeb(body as import('stream/web').ReadableStream<Uint8Array>)
    // The source can fail before the writer reads it: a zip entry that
    // inflates past its declared size is failed by the reader at once, while
    // the writer is still opening its temp file. A stream failing with no
    // listener is fatal to the process; with one, the failure reaches the
    // writer's iteration and rejects the write like any other.
    source?.on('error', () => {})
    const chunks = source ?? [asBuffer(body as Uint8Array)]
    try {
      const attempt = () => writeFileAtomicStream(target.abs, chunks, {
        ...atomicWriteOptions(options),
        fsync: options?.flush === true,
        overwrite: options?.overwrite,
        lock: options?.lock,
        beforePublish: options?.beforePublish,
        validate: async (handle, temporaryPath) => {
          if (target.root) {
            await this.assertConfinedHandle(handle, temporaryPath, target.root)
            const parent = path.dirname(target.abs)
            if (await fs.promises.realpath(parent) !== parent) throw new WorkspaceFileError('outside-workspace')
          }
        },
      })
      if (options?.confined) await attempt()
      else await this.writing(target.abs, attempt)
    } catch (error) {
      // A destination that could not be opened (or written) leaves the
      // source unread; end it, or the file behind it stays open.
      source?.destroy()
      fromWriteError(error)
    }
    const stat = await fs.promises.stat(target.abs).catch(fromFsError)
    return { size: stat.size }
  }

  /** `write` for a body that may be a stream: the stream is ended whichever way the write fails, or the file behind it stays open. */
  private async writeBodyConfined(
    beneath: Beneath,
    workspacePath: string,
    body: ReadableStream<Uint8Array> | Uint8Array,
    options?: LocalWriteOptions,
  ): Promise<{ size: number }> {
    const source = body instanceof Uint8Array ? null : Readable.fromWeb(body as import('stream/web').ReadableStream<Uint8Array>)
    // A stream failing with no listener is fatal to the process; with one, the failure reaches the
    // writer's iteration and rejects the write like any other.
    source?.on('error', () => {})
    try {
      const size = await this.writeConfined(beneath, workspacePath, source ?? [asBuffer(body as Uint8Array)], {
        flush: options?.flush === true,
        write: options,
      })
      return { size }
    } catch (error) {
      source?.destroy()
      return fromConfinedWriteError(error)
    }
  }

  /** Delete beneath the root: the entry is looked at and removed by its name in its held folder, and nothing is removed through a link. */
  private async deleteConfined(beneath: Beneath, workspacePath: string, options?: { recursive?: boolean; confined?: boolean }): Promise<void> {
    const { rel, root } = this.absolute(workspacePath)
    if (rel === '') throw new WorkspaceFileError('invalid-path', 'The workspace root cannot be deleted')
    const { calls } = beneath
    const { dir, name } = splitWorkspacePath(rel)
    try {
      await this.inRoot(root, (held) =>
        withFolder(beneath, held.fd, dir, { create: false }, async (folder) => {
          const facts = await statName(calls, folder, name)
          if (facts.kind === 'directory') {
            if (!options?.recursive) throw new WorkspaceFileError('not-a-file', 'Path is a directory; delete it with recursive')
            await removeTree(calls, folder, name)
            return
          }
          // A cross-agent delete refuses a link outright; any other removes it, as a link.
          if (facts.kind === 'link' && options?.confined) throw new WorkspaceFileError('outside-workspace')
          await calls.unlinkAt(folder, name)
        }),
      )
    } catch (error) {
      // Nothing there to delete, at any step: done.
      if (isNativeAbsence(error)) return
      return fromConfinedError(error)
    }
  }

  async delete(workspacePath: string, options?: { recursive?: boolean; confined?: boolean }): Promise<void> {
    const { rel, abs, root } = this.absolute(workspacePath)
    if (rel === '') throw new WorkspaceFileError('invalid-path', 'The workspace root cannot be deleted')
    const beneath = await this.beneath()
    if (beneath) return this.deleteConfined(beneath, workspacePath, options)
    if (await this.folderLeadsOutside(abs, root)) throw new WorkspaceFileError('outside-workspace')
    // lstat, not stat: a link is removed as a link, never followed.
    let stat: fs.Stats
    try {
      stat = await fs.promises.lstat(abs)
    } catch (error) {
      if (isAbsence(error)) return
      return fromFsError(error)
    }
    if (stat.isDirectory() && !options?.recursive) {
      throw new WorkspaceFileError('not-a-file', 'Path is a directory; delete it with recursive')
    }
    let destination = abs
    if (options?.confined) {
      if (stat.isSymbolicLink()) throw new WorkspaceFileError('outside-workspace')
      const canonicalRoot = await fs.promises.realpath(root).catch(fromFsError)
      destination = await fs.promises.realpath(abs).catch(fromFsError)
      if (!isPathWithinDir(canonicalRoot, destination) || destination === canonicalRoot) {
        throw new WorkspaceFileError('outside-workspace')
      }
      const current = await fs.promises.lstat(destination).catch(fromFsError)
      if (current.ino !== stat.ino || current.dev !== stat.dev || current.isSymbolicLink()) {
        throw new WorkspaceFileError('outside-workspace')
      }
    }
    await fs.promises.rm(destination, { recursive: stat.isDirectory(), force: true }).catch(fromFsError)
  }

  async mkdir(workspacePath: string): Promise<void> {
    const beneath = await this.beneath()
    if (beneath) {
      const { rel, root } = this.absolute(workspacePath)
      await this.inRootForWrite(root, async (held) => {
        await beneath.calls.close(await openFolder(beneath, held.fd, rel, { create: true }))
      }).catch((error: unknown) => {
        // A file, or a link to nowhere, sits where a folder was to be made.
        if (nativeCode(error) === 'EEXIST') throw new WorkspaceFileError('not-a-directory', 'A file is in the way')
        return fromConfinedWriteError(error)
      })
      return
    }
    const { abs, root } = this.absolute(workspacePath)
    if (await this.entryLeadsOutside(abs, root)) throw new WorkspaceFileError('outside-workspace')
    await ensureDirectory(abs)
  }

  async append(workspacePath: string, bytes: Uint8Array | string): Promise<void> {
    const { abs } = this.forWrite(workspacePath)
    const data = typeof bytes === 'string' ? Buffer.from(bytes, 'utf-8') : asBuffer(bytes)
    const beneath = await this.beneath()
    if (beneath) {
      const { rel, root } = this.absolute(workspacePath)
      const { calls } = beneath
      // Non-blocking, so a named pipe at the name with nobody reading it is refused instead of waited on.
      const flags = OPEN.O_WRONLY | OPEN.O_APPEND | OPEN.O_CREAT | OPEN.O_NONBLOCK
      // False once bytes are on their way: an append made again would be there twice.
      let appending = false
      await appendSerialized(abs, () =>
        this.inRootForWrite(root, async (held) => {
          let fd: number
          try {
            fd = await openBeneath(beneath, held.fd, rel, flags, 0o666)
          } catch (error) {
            // The folder is missing: made only now that the append found it so, as a write does.
            if (nativeCode(error) !== 'ENOENT') throw error
            await calls.close(await openFolder(beneath, held.fd, splitWorkspacePath(rel).dir, { create: true }))
            fd = await openBeneath(beneath, held.fd, rel, flags, 0o666)
          }
          try {
            // Appended to a file only: never to a pipe or a device node the agent left at the name.
            if (!(await fstatOf(fd)).isFile()) throw new WorkspaceFileError('not-a-file')
            appending = true
            await writeBuffer(fd, data)
          } finally {
            await calls.close(fd)
          }
        }, () => !appending),
      ).catch(fromConfinedWriteError)
      return
    }
    if (await this.entryLeadsOutside(abs, this.absolute(workspacePath).root)) throw new WorkspaceFileError('outside-workspace')
    await appendSerialized(abs, () => this.writing(abs, () => fs.promises.appendFile(abs, data))).catch(fromWriteError)
  }
}
