/**
 * The operating system's file calls that take a held folder, which Node does
 * not offer: `openat`, Linux's `openat2`, `readlinkat`, and on Windows their
 * `ntdll` counterparts (`native-calls-windows.ts`). Reached through koffi,
 * which the desktop app already ships for its Swift bridges, so there is no
 * compiled code of ours.
 *
 * Why these matter: a Node file call takes a path, and whoever controls a
 * folder on that path can swap it for a link between any check and the call.
 * A call that takes a folder already held open, and one name inside it, has
 * no path to swap.
 *
 * Contract of everything here:
 *   - A call runs on koffi's worker threads, never on the event loop: a disk
 *     that stalls (network storage) must not stall the server.
 *   - A failure rejects with `NativeCallError`, whose `code` is the errno
 *     name Node would use (`ENOENT`, `ELOOP`, …).
 *   - A returned number is an open file descriptor the caller now owns and
 *     must close. Nothing else will.
 */
import * as fs from 'fs'
import * as os from 'os'
import { noteStorageCall, type StorageCall } from './storage-observer'

/** A native call that failed, shaped like Node's own filesystem errors. */
export class NativeCallError extends Error {
  constructor(
    readonly syscall: string,
    /** The errno name (`ENOENT`), or the number as text for one Node has no name for. */
    readonly code: string,
    readonly errno: number,
  ) {
    super(`${code}: ${syscall} failed`)
    this.name = 'NativeCallError'
  }
}

export interface NativeCalls {
  readonly platform: 'linux' | 'darwin' | 'win32'
  /**
   * Open `path` under the folder `dirFd`, refused by the kernel if it leads
   * out of that folder by any means (a link, `..`, an absolute path). A link
   * that stays inside is followed. A refusal is `EXDEV` on every platform,
   * whatever the kernel itself calls it.
   *
   * Only as good as the kernel: one that does not know the flag may ignore
   * it. `probeConfinementTier` is what establishes that it works here.
   */
  openBeneathKernel(dirFd: number, path: string, flags: number, mode?: number, countAs?: StorageCall | null): Promise<number>
  /**
   * Plain `openat`: `path` relative to the folder `dirFd`, resolved the
   * ordinary way. `countAs` names what this open is the storage call of, for
   * the storage observer (`readFile` when the whole file is read from it and
   * closed); null when a call already counted covers it.
   */
  openAt(dirFd: number, path: string, flags: number, mode?: number, countAs?: StorageCall | null): Promise<number>
  /** The target text of the link named `name` in the folder `dirFd`. `EINVAL` when it is not a link. */
  readLinkAt(dirFd: number, name: string): Promise<string>
  close(fd: number): Promise<void>
  /** Make the folder `name` in the folder `dirFd`. `EEXIST` when the name is taken, by anything. */
  mkdirAt(dirFd: number, name: string, mode: number): Promise<void>
  /**
   * Remove the entry `name` from the folder `dirFd`: a file, or a link itself
   * (never what it points at). `directory: true` removes an empty folder
   * instead, and only a folder.
   */
  unlinkAt(dirFd: number, name: string, options?: { directory?: boolean }): Promise<void>
  /**
   * Move `fromName` in the folder `fromDirFd` onto `toName` in the folder
   * `toDirFd`, replacing what is there, in one step. Both are single names in
   * held folders: neither end can be redirected by a link.
   */
  renameAt(fromDirFd: number, fromName: string, toDirFd: number, toName: string): Promise<void>
  /**
   * The entries of the folder open as `dirFd`, read from the handle: no path
   * is looked up, so it lists the folder that was opened whatever has happened
   * to its name since. `.` and `..` are left out. `unknown` is a filesystem
   * that does not say what an entry is; the caller looks.
   */
  listFolder(dirFd: number): Promise<FolderEntry[]>
  /**
   * Where the open file or folder `fd` is now, as the kernel reports it: an
   * absolute path with no link left in it. Answered from what the kernel
   * already holds for the descriptor; it does not go to the storage. Rejects with `ENOENT` when it has
   * been removed since it was opened, and with `ENOSYS` where the kernel
   * cannot say (Linux without `/proc`).
   */
  pathOf(fd: number): Promise<string>
  /**
   * Flags for a handle that is only looked at (`fstat`, `pathOf`), never read.
   * On Linux it opens a file this process may not read, as a plain `stat`
   * would. macOS has no such handle: there the open needs read permission, and
   * `statAt` is the way to look at a file without it.
   */
  readonly LOOK_ONLY: number
  /**
   * macOS and Windows: what `path` under the folder `dirFd` is, without
   * opening it, so without needing permission to read it. `flags` are macOS
   * `fstatat`'s; the three this module uses are exported below (Windows
   * answers `NO_FOLLOW` and `NO_LINKS`). Undefined on Linux, where a
   * `LOOK_ONLY` handle and `fstat` do the same job.
   */
  statAt: ((dirFd: number, path: string, flags: number) => Promise<FileFacts>) | undefined
  /** Same flags and confinement as statAt. Windows can skip its separate volume lookup for metadata-only callers. */
  statMetadataAt?: (dirFd: number, path: string, flags: number) => Promise<FileMetadata>
  /**
   * Refuses a link anywhere in the path, in one call (macOS `O_NOFOLLOW_ANY`,
   * Windows `OBJ_DONT_REPARSE`). Undefined where there is no such flag.
   */
  readonly O_NOFOLLOW_ANY: number | undefined
  /** A handle on a path without opening the file (Linux `O_PATH`). Undefined where there is no such flag. */
  readonly O_PATH: number | undefined
  /** Called with the name of each native call as it is made; the perf suite counts them. Null stops it. */
  observe(observer: ((call: string) => void) | null): void
}

/** What a file is, in the terms `LocalFileOps` reports: the same facts from `fstat` and from `statAt`. */
export interface FileFacts {
  kind: 'file' | 'directory' | 'link' | 'other'
  size: number
  mtimeMs: number
  birthtimeMs: number
  /** The permission bits only. */
  mode: number
  uid: number
  gid: number
  /** Which file this is: the pair is the same for two looks at one file and differs between two files. */
  dev: number
  ino: number
}

/** Public metadata lookups do not use the volume and file identifiers to compare identities. */
export type FileMetadata = Omit<FileFacts, 'dev' | 'ino'>

/** The same facts from Node's own stat of an open descriptor. */
export function factsOf(stat: fs.Stats): FileFacts {
  return {
    kind: stat.isFile() ? 'file' : stat.isDirectory() ? 'directory' : stat.isSymbolicLink() ? 'link' : 'other',
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    birthtimeMs: stat.birthtimeMs,
    mode: stat.mode & 0o777,
    uid: stat.uid,
    gid: stat.gid,
    dev: stat.dev,
    ino: stat.ino,
  }
}

/** `fstatat` flags on macOS. `BENEATH` exists from macOS 15.4; an older kernel answers it with `EINVAL`. */
export const DARWIN_STAT_AT = {
  /** Look at a link itself, not what it points at. */
  NO_FOLLOW: 0x0020,
  /** Refuse a link on the way to the last name, and report a link at the last name as the link itself. */
  NO_LINKS: 0x0800,
  /** Refuse a path that leaves the folder; follow links that stay inside. */
  BENEATH: 0x2000,
} as const

export interface FolderEntry {
  name: string
  kind: 'file' | 'directory' | 'link' | 'other' | 'unknown'
}

export type NativeCallsLoad = { ok: true; calls: NativeCalls } | { ok: false; reason: string }

type OpenFlagName = 'O_RDONLY' | 'O_WRONLY' | 'O_RDWR' | 'O_CREAT' | 'O_EXCL' | 'O_TRUNC' | 'O_APPEND' | 'O_DIRECTORY' | 'O_NOFOLLOW' | 'O_NONBLOCK'

/** Bits for the open flags Node does not define on Windows. Only ever passed to `NativeCalls.openAt`, never to `fs`. */
const WINDOWS_ONLY_OPEN_FLAGS: Partial<Record<OpenFlagName, number>> = { O_DIRECTORY: 0x00100000, O_NOFOLLOW: 0x00200000, O_NONBLOCK: 0 }

/**
 * The open flags to give `NativeCalls.openAt` and `openBeneath`: Node's own
 * on macOS and Linux, and on Windows Node's seven plus the three it does not
 * define there, which `native-calls-windows.ts` reads. Read when used, not
 * when this module loads: a test that replaces `fs` with a fake may leave
 * `constants` out.
 */
export const OPEN: Readonly<Record<OpenFlagName, number>> = new Proxy({} as Record<OpenFlagName, number>, {
  get: (_target, name) => {
    const flag = name as OpenFlagName
    if (process.platform === 'win32' && WINDOWS_ONLY_OPEN_FLAGS[flag] !== undefined) return WINDOWS_ONLY_OPEN_FLAGS[flag]
    return fs.constants[flag]
  },
})

/**
 * Errno numbers to names. Some numbers have two names (`EAGAIN` and
 * `EWOULDBLOCK` are one number on Linux); the first listed is kept, which is
 * the one Node's own errors use and the one the retry below looks for.
 */
/**
 * What each native call is, in the terms the storage observer counts, unless
 * its caller names it otherwise. Not here because they never reach storage:
 * reading a held folder's entries (named at the folder's open, as `readdir`),
 * and asking where an open file is (answered by the kernel from what it
 * already holds).
 */
const STORAGE_CALL: Record<string, StorageCall> = {
  openat: 'open',
  openat2: 'open',
  fstatat: 'stat',
  readlinkat: 'readlink',
  mkdirat: 'mkdir',
  unlinkat: 'unlink',
  renameat: 'rename',
}

const ERRNO_NAMES = new Map<number, string>()
for (const [name, value] of Object.entries(os.constants.errno)) {
  if (!ERRNO_NAMES.has(value)) ERRNO_NAMES.set(value, name)
}

/** How many times a call is made before an errno this system does not have is believed. */
const UNKNOWN_ERRNO_ATTEMPTS = 4

/** macOS's `ENOTCAPABLE`: a real errno that Node's table does not list. */
const ERRNO_NODE_DOES_NOT_LIST = process.platform === 'darwin' ? [107] : []

function isErrnoOfThisSystem(errno: number): boolean {
  return ERRNO_NAMES.has(errno) || ERRNO_NODE_DOES_NOT_LIST.includes(errno)
}

let unknownErrnoSeen = false

/** Said once per process: enough to know it happens on a machine, without a line per call. */
function noteUnknownErrno(call: string, errno: number): void {
  if (unknownErrnoSeen) return
  unknownErrnoSeen = true
  console.warn(`[workspace-confinement] ${call} answered with errno ${errno}, which this system does not define; asked again`)
}

/** Reads the errno of the native call whose callback is running. Replaced by a test to make one up. */
let readErrno: () => number = () => 0

export function setErrnoReaderForTests(reader: ((real: () => number) => number) | null): void {
  const real = realErrnoReader
  readErrno = reader && real ? () => reader(real) : (real ?? (() => 0))
}

let realErrnoReader: (() => number) | null = null

/** The name of an errno number, or the number as text when it has none. */
export function nameOfErrno(errno: number): string {
  return ERRNO_NAMES.get(errno) ?? String(errno)
}

/** macOS's answer to a path that leaves the folder under `O_RESOLVE_BENEATH`. Node has no name for it. */
const DARWIN_ENOTCAPABLE = 107
const DARWIN_O_RESOLVE_BENEATH = 0x1000
const DARWIN_O_NOFOLLOW_ANY = 0x20000000
const LINUX_O_PATH = 0x200000
/**
 * Close the descriptor in any child process this one starts, as Node does for
 * its own opens; Node does not export the flag. Node's own way of starting a
 * child closes inherited descriptors regardless, so this is for any other way
 * one gets started (a native library that forks). Not covered by a test: a
 * child started from Node never inherits either way. The same value on every
 * architecture of each platform.
 */
const O_CLOEXEC = process.platform === 'darwin' ? 0x1000000 : 0x80000
/** The same number on every Linux architecture. */
const LINUX_SYS_OPENAT2 = 437
const LINUX_RESOLVE_NO_MAGICLINKS = 0x02
const LINUX_RESOLVE_BENEATH = 0x08
/** `sizeof(struct open_how)`: three 64-bit fields. */
const LINUX_OPEN_HOW_SIZE = 24
/** `getdents64`'s number, which unlike `openat2`'s differs by architecture. */
const LINUX_SYS_GETDENTS64: Partial<Record<NodeJS.Architecture, number>> = { arm64: 61, x64: 217 }
/** A handle for watching a file: opens without permission to read it, which is all a look needs. */
const DARWIN_O_EVTONLY = 0x8000
/** `unlinkat`: remove a folder, as `rmdir` does. */
const AT_REMOVEDIR = process.platform === 'darwin' ? 0x0080 : 0x200
const DARWIN_F_GETPATH = 50
/** `MAXPATHLEN`, the size `F_GETPATH` requires of its buffer. */
const DARWIN_PATH_MAX_BYTES = 1024
/** `getattrlistbulk`: ask for each entry's name and what kind of thing it is. */
const DARWIN_ATTR_CMN_NAME = 0x00000001
const DARWIN_ATTR_CMN_OBJTYPE = 0x00000008
const DARWIN_ATTR_CMN_RETURNED_ATTRS = 0x80000000
/** Room for a few hundred entries per call; a large folder takes several calls. */
const FOLDER_BATCH_BYTES = 64 * 1024

/** The kernel asks for a retry when something was renamed while it resolved the path. */
const LINUX_BENEATH_RETRIES = 5
/** The longest link target either platform stores. */
const LINK_TARGET_MAX_BYTES = 4096
/** What Linux adds to the location of an open file that has been removed. */
const DELETED_MARK = ' (deleted)'

/**
 * koffi refuses a call when 256 are already queued. Ours wait here instead,
 * well below that, so a burst (a folder upload, a listing of every agent)
 * slows down rather than fails.
 */
export const MAX_CALLS_IN_FLIGHT = 64

type AsyncNative = { async: (...args: unknown[]) => void }

let loading: Promise<NativeCallsLoad> | null = null

/**
 * Load the bindings, once per process. Never throws: a platform with no koffi
 * build, a missing C library or a missing symbol is an answer (`ok: false`)
 * the caller turns into a fallback, not a crash at startup.
 */
export function loadNativeCalls(): Promise<NativeCallsLoad> {
  loading ??= bind().catch((error: unknown) => ({
    ok: false as const,
    reason: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
  }))
  return loading
}

async function bind(): Promise<NativeCallsLoad> {
  const platform = process.platform
  if (platform === 'win32') return (await import('./native-calls-windows')).bindWindows()
  if (platform !== 'linux' && platform !== 'darwin') return { ok: false, reason: `not built for ${platform}` }
  // Imported here: koffi throws on import where it has no native addon.
  const koffi = (await import('koffi')).default
  realErrnoReader = () => koffi.errno()
  readErrno = realErrnoReader
  const libc = koffi.load(platform === 'linux' ? 'libc.so.6' : '/usr/lib/libSystem.B.dylib')

  // C declares `openat` variadic: the mode is a trailing argument, read only
  // with O_CREAT. koffi cannot make a variadic call on a worker thread, so it
  // is bound twice with fixed arguments: without a mode, and with one.
  const openat = libc.func('int openat(int dirfd, const char *path, int flags)') as unknown as AsyncNative
  // Passing a variadic argument as a fixed one is only right where both travel
  // the same way. On Linux and on Intel Macs they do: the fourth argument is in
  // a register either way. On Apple silicon a variadic argument is read from
  // the stack, and a fourth fixed argument would go in a register and be lost.
  // Five unused arguments fill the remaining registers there, so the mode is
  // the first thing on the stack, which is where `openat` looks for it. The
  // "creates a file inside, with the mode asked for" test is what holds this.
  const modeOnStack = platform === 'darwin' && process.arch === 'arm64'
  const openatCreating = libc.func(
    modeOnStack
      ? 'int openat(int dirfd, const char *path, int flags, long r3, long r4, long r5, long r6, long r7, uint32 mode)'
      : 'int openat(int dirfd, const char *path, int flags, uint32 mode)',
  ) as unknown as AsyncNative
  const readlinkat = libc.func('long readlinkat(int dirfd, const char *path, _Out_ uint8_t *buf, size_t size)') as unknown as AsyncNative
  let openat2: AsyncNative | null = null
  if (platform === 'linux') {
    koffi.struct('workspace_confinement_open_how', { flags: 'uint64', mode: 'uint64', resolve: 'uint64' })
    openat2 = libc.func('long syscall(long number, int dirfd, const char *path, workspace_confinement_open_how *how, size_t size)') as unknown as AsyncNative
  }

  let getdents: AsyncNative | null = null
  let getattrlistbulk: AsyncNative | null = null
  let fcntlGetPath: AsyncNative | null = null
  if (platform === 'linux') {
    if (LINUX_SYS_GETDENTS64[process.arch] === undefined) return { ok: false, reason: `no getdents64 number known for ${process.arch}` }
    getdents = libc.func('long syscall(long number, int fd, _Out_ uint8_t *buffer, size_t size)') as unknown as AsyncNative
  } else {
    getattrlistbulk = libc.func('int getattrlistbulk(int dirfd, const uint8_t *attributes, _Out_ uint8_t *buffer, size_t size, uint64_t options)') as unknown as AsyncNative
    // `fcntl` is variadic too: its third argument goes on the stack on Apple silicon, as `openat`'s mode does.
    fcntlGetPath = libc.func(
      modeOnStack
        ? 'int fcntl(int fd, int command, long r2, long r3, long r4, long r5, long r6, long r7, _Out_ uint8_t *path)'
        : 'int fcntl(int fd, int command, _Out_ uint8_t *path)',
    ) as unknown as AsyncNative
  }

  // Intel Macs keep the old 32-bit-inode `fstatat` under the plain name; the one that fills the struct read below has a suffix.
  const fstatat =
    platform === 'darwin'
      ? (libc.func(`int ${process.arch === 'arm64' ? 'fstatat' : 'fstatat$INODE64'}(int dirfd, const char *path, _Out_ uint8_t *stat, int flags)`) as unknown as AsyncNative)
      : null

  const mkdirat = libc.func('int mkdirat(int dirfd, const char *path, uint32 mode)') as unknown as AsyncNative
  const unlinkat = libc.func('int unlinkat(int dirfd, const char *path, int flags)') as unknown as AsyncNative
  const renameat = libc.func('int renameat(int fromdirfd, const char *from, int todirfd, const char *to)') as unknown as AsyncNative

  let observer: ((call: string) => void) | null = null
  let inFlight = 0
  const waiting: Array<() => void> = []

  /**
   * Make one native call on a worker thread. `finish` reads the result; the
   * errno is only readable here, inside the call's own callback, because the
   * next call on that thread overwrites it.
   *
   * A failed call whose errno is not one this system has is made again. That
   * happens: macOS has been seen to answer a create of a name that is taken
   * with errno 316, a number it does not define, once in several thousand
   * such calls, where every other time it answers `EEXIST`. An answer like
   * that says nothing about what went wrong, and acting on it would turn
   * "that file exists" into a failed copy. The call failed, so it changed
   * nothing and can be asked again; the second answer has always been the
   * real one. After a few such answers in a row the last is reported as it
   * is, for the caller to fail on.
   */
  const call = async <T>(name: string, fn: AsyncNative, args: unknown[], finish: (result: number) => T, counted: StorageCall | null = STORAGE_CALL[name] ?? null): Promise<T> => {
    // Before it waits its turn: a simulated delay stands for the storage's own time, not for our queue.
    const held = counted ? noteStorageCall(counted) : undefined
    if (held) await held
    if (inFlight >= MAX_CALLS_IN_FLIGHT) await new Promise<void>((resolve) => waiting.push(resolve))
    inFlight++
    try {
      for (let attempt = 1; ; attempt++) {
        observer?.(name)
        const answer = await new Promise<{ result: number } | { errno: number }>((resolve, reject) => {
          fn.async(...args, (error: Error | null, raw: number | bigint) => {
            // First thing, before any other work on this thread can disturb it.
            const errno = readErrno()
            if (error) return reject(error)
            const result = Number(raw)
            resolve(result >= 0 ? { result } : { errno })
          })
        })
        if ('result' in answer) return finish(answer.result)
        if (isErrnoOfThisSystem(answer.errno) || attempt >= UNKNOWN_ERRNO_ATTEMPTS) {
          throw new NativeCallError(name, nameOfErrno(answer.errno), answer.errno)
        }
        noteUnknownErrno(name, answer.errno)
      }
    } finally {
      inFlight--
      waiting.shift()?.()
    }
  }

  /** An open for a look only is the `stat` (or `lstat`) it stands in for. */
  const countedOpen = (flags: number): StorageCall =>
    platform === 'linux' && flags & LINUX_O_PATH ? (flags & fs.constants.O_NOFOLLOW ? 'lstat' : 'stat') : 'open'

  const rawOpenAt = (dirFd: number, path: string, flags: number, mode: number | undefined, countAs: StorageCall | null | undefined): Promise<number> => {
    const counted = countAs === undefined ? countedOpen(flags) : countAs
    if (!(flags & fs.constants.O_CREAT)) return call('openat', openat, [dirFd, path, flags], (fd) => fd, counted)
    const padding = modeOnStack ? [0, 0, 0, 0, 0] : []
    return call('openat', openatCreating, [dirFd, path, flags, ...padding, mode ?? 0o666], (fd) => fd, counted)
  }

  const openAt: NativeCalls['openAt'] = (dirFd, path, flags, mode, countAs) => rawOpenAt(dirFd, path, flags | O_CLOEXEC, mode, countAs)

  const leadsOut = (error: unknown): never => {
    // One code for "this path leaves the folder", so callers need not know the platform.
    if (error instanceof NativeCallError && error.errno === DARWIN_ENOTCAPABLE && platform === 'darwin') {
      throw new NativeCallError(error.syscall, 'EXDEV', error.errno)
    }
    throw error
  }

  const openBeneathKernel: NativeCalls['openBeneathKernel'] = async (dirFd, path, flags, mode, countAs) => {
    if (!openat2) {
      return rawOpenAt(dirFd, path, flags | O_CLOEXEC | DARWIN_O_RESOLVE_BENEATH, mode, countAs).catch(leadsOut)
    }
    const how = {
      flags: flags | O_CLOEXEC,
      // The kernel rejects a mode that comes without O_CREAT.
      mode: flags & fs.constants.O_CREAT ? (mode ?? 0o666) : 0,
      resolve: LINUX_RESOLVE_BENEATH | LINUX_RESOLVE_NO_MAGICLINKS,
    }
    for (let attempt = 0; ; attempt++) {
      try {
        return await call('openat2', openat2, [LINUX_SYS_OPENAT2, dirFd, path, how, LINUX_OPEN_HOW_SIZE], (fd) => fd, attempt > 0 ? null : countAs === undefined ? countedOpen(flags) : countAs)
      } catch (error) {
        if (!(error instanceof NativeCallError) || error.code !== 'EAGAIN' || attempt >= LINUX_BENEATH_RETRIES) throw error
      }
    }
  }

  const readLinkAt: NativeCalls['readLinkAt'] = (dirFd, name) => {
    const target = Buffer.alloc(LINK_TARGET_MAX_BYTES)
    return call('readlinkat', readlinkat, [dirFd, name, target, target.length], (length) => target.toString('utf8', 0, length))
  }

  const close: NativeCalls['close'] = (fd) =>
    new Promise((resolve, reject) => fs.close(fd, (error) => (error ? reject(error) : resolve())))

  const listFolderLinux = async (dirFd: number): Promise<FolderEntry[]> => {
    const entries: FolderEntry[] = []
    const buffer = Buffer.alloc(FOLDER_BATCH_BYTES)
    const number = LINUX_SYS_GETDENTS64[process.arch]!
    for (;;) {
      const filled = await call('getdents64', getdents!, [number, dirFd, buffer, buffer.length], (bytes) => bytes, null)
      if (filled === 0) return entries
      // struct linux_dirent64: ino (8), off (8), reclen (2), type (1), then the name, NUL-terminated.
      for (let at = 0; at < filled; at += buffer.readUInt16LE(at + 16)) {
        const nameStart = at + 19
        const name = buffer.toString('utf8', nameStart, buffer.indexOf(0, nameStart))
        if (name === '.' || name === '..') continue
        const type = buffer.readUInt8(at + 18)
        entries.push({ name, kind: type === 8 ? 'file' : type === 4 ? 'directory' : type === 10 ? 'link' : type === 0 ? 'unknown' : 'other' })
      }
    }
  }

  const listFolderDarwin = async (dirFd: number): Promise<FolderEntry[]> => {
    const entries: FolderEntry[] = []
    // struct attrlist: bitmapcount (2) = 5, reserved (2), then five attribute groups (4 each); only the common one is asked for.
    const attributes = Buffer.alloc(24)
    attributes.writeUInt16LE(5, 0)
    attributes.writeUInt32LE((DARWIN_ATTR_CMN_RETURNED_ATTRS | DARWIN_ATTR_CMN_NAME | DARWIN_ATTR_CMN_OBJTYPE) >>> 0, 4)
    const buffer = Buffer.alloc(FOLDER_BATCH_BYTES)
    for (;;) {
      const count = await call('getattrlistbulk', getattrlistbulk!, [dirFd, attributes, buffer, buffer.length, 0], (entriesReturned) => entriesReturned, null)
      if (count === 0) return entries
      let at = 0
      for (let i = 0; i < count; i++) {
        // Each entry: its length (4), which attributes it carries (five groups, 4 each), then those attributes in order.
        const length = buffer.readUInt32LE(at)
        const returned = buffer.readUInt32LE(at + 4)
        let field = at + 24
        let name = ''
        if (returned & DARWIN_ATTR_CMN_NAME) {
          // attrreference_t: where the name is, counted from this field, and its length with the NUL.
          const nameAt = field + buffer.readInt32LE(field)
          name = buffer.toString('utf8', nameAt, nameAt + buffer.readUInt32LE(field + 4) - 1)
          field += 8
        }
        // fsobj_type_t, the vnode type: VREG 1, VDIR 2, VLNK 5.
        const type = returned & DARWIN_ATTR_CMN_OBJTYPE ? buffer.readUInt32LE(field) : 0
        if (name !== '' && name !== '.' && name !== '..') {
          entries.push({ name, kind: type === 1 ? 'file' : type === 2 ? 'directory' : type === 5 ? 'link' : type === 0 ? 'unknown' : 'other' })
        }
        at += length
      }
    }
  }

  const statAt = async (dirFd: number, path: string, flags: number): Promise<FileFacts> => {
    // struct stat (64-bit inodes), 144 bytes: dev (4), mode (2), nlink (2), ino (8), uid (4), gid (4), rdev (4),
    // padding (4), then four timespecs of two 8-byte fields (access, modify, change, birth), then size (8).
    const stat = Buffer.alloc(144)
    await call('fstatat', fstatat!, [dirFd, path, stat, flags], () => undefined, flags & DARWIN_STAT_AT.NO_FOLLOW ? 'lstat' : 'stat').catch(leadsOut)
    const type = stat.readUInt16LE(4) & fs.constants.S_IFMT
    const milliseconds = (at: number): number => Number(stat.readBigInt64LE(at)) * 1000 + Number(stat.readBigInt64LE(at + 8)) / 1e6
    return {
      kind: type === fs.constants.S_IFREG ? 'file' : type === fs.constants.S_IFDIR ? 'directory' : type === fs.constants.S_IFLNK ? 'link' : 'other',
      size: Number(stat.readBigInt64LE(96)),
      mtimeMs: milliseconds(48),
      birthtimeMs: milliseconds(80),
      mode: stat.readUInt16LE(4) & 0o777,
      uid: stat.readUInt32LE(16),
      gid: stat.readUInt32LE(20),
      dev: stat.readInt32LE(0),
      ino: Number(stat.readBigUInt64LE(8)),
    }
  }

  /**
   * True when what `fd` holds is the entry at `location`. Asked only of a location ending in the
   * kernel's mark for a removed file, to tell a live file with that name from a removed one. "Nothing
   * links to it" settles a removed file from the descriptor alone. Something may still link to it and
   * the name it was opened by be gone all the same (another name for the same file, or a file moved
   * over it), so otherwise the entry now at the location is compared with the one held.
   */
  const isTheFileAt = async (fd: number, location: string): Promise<boolean> => {
    const stat = (look: (done: (error: Error | null, stat: fs.Stats) => void) => void): Promise<fs.Stats | null> =>
      new Promise((resolve) => look((error, found) => resolve(error ? null : found)))
    const heldStat = await stat((done) => fs.fstat(fd, done))
    if (!heldStat || heldStat.nlink === 0) return false
    const current = await stat((done) => fs.lstat(location, done))
    return current !== null && current.ino === heldStat.ino && current.dev === heldStat.dev
  }

  const pathOf: NativeCalls['pathOf'] = async (fd) => {
    if (fcntlGetPath) {
      const buffer = Buffer.alloc(DARWIN_PATH_MAX_BYTES)
      const padding = modeOnStack ? [0, 0, 0, 0, 0, 0] : []
      await call('fcntl', fcntlGetPath, [fd, DARWIN_F_GETPATH, ...padding, buffer], () => undefined, null)
      return buffer.toString('utf8', 0, buffer.indexOf(0))
    }
    observer?.('readlink')
    try {
      const location = await fs.promises.readlink(`/proc/self/fd/${fd}`)
      // The kernel marks a file removed since it was opened, and such a file is nowhere. But a file may
      // simply be called that. It is where the kernel says only if the file at that location is the one held.
      if (location.endsWith(DELETED_MARK) && !(await isTheFileAt(fd, location))) throw new NativeCallError('readlink', 'ENOENT', 0)
      return location
    } catch (error) {
      if (error instanceof NativeCallError) throw error
      // No `/proc` here: the kernel cannot be asked, which is not the same as the file being gone.
      throw new NativeCallError('readlink', 'ENOSYS', 0)
    }
  }

  return {
    ok: true,
    calls: {
      platform,
      openBeneathKernel,
      openAt,
      readLinkAt,
      close,
      mkdirAt: (dirFd, name, mode) => call('mkdirat', mkdirat, [dirFd, name, mode], () => undefined),
      unlinkAt: (dirFd, name, options) => call('unlinkat', unlinkat, [dirFd, name, options?.directory ? AT_REMOVEDIR : 0], () => undefined),
      renameAt: (fromDirFd, fromName, toDirFd, toName) => call('renameat', renameat, [fromDirFd, fromName, toDirFd, toName], () => undefined),
      listFolder: platform === 'linux' ? listFolderLinux : listFolderDarwin,
      pathOf,
      LOOK_ONLY: platform === 'linux' ? LINUX_O_PATH : DARWIN_O_EVTONLY | fs.constants.O_NONBLOCK,
      statAt: fstatat ? statAt : undefined,
      O_NOFOLLOW_ANY: platform === 'darwin' ? DARWIN_O_NOFOLLOW_ANY : undefined,
      O_PATH: platform === 'linux' ? LINUX_O_PATH : undefined,
      observe: (next) => {
        observer = next
      },
    },
  }
}
