/**
 * The Windows side of `native-calls.ts`: the same `NativeCalls`, built from
 * the Windows kernel's own file calls (`ntdll`), reached through koffi as the
 * macOS and Linux calls are.
 *
 * What makes them confining is the same idea in Windows terms:
 *   - `NtCreateFile` opens a name relative to a folder handle already held
 *     (`OBJECT_ATTRIBUTES.RootDirectory`), the way `openat` does.
 *   - `OBJ_DONT_REPARSE` makes that open fail if any junction or symbolic
 *     link is met on the way, the final name included: macOS's
 *     `O_NOFOLLOW_ANY`. There is no Windows call that follows a link only
 *     while it stays inside a folder, so this platform runs the `walk` tier,
 *     with this flag as its one-call shortcut.
 *   - `FILE_OPEN_REPARSE_POINT` opens a link itself rather than what it
 *     points at, which is what reading, renaming and removing a link need.
 *
 * Node's file calls work on CRT descriptors, not Windows handles. Each handle
 * opened here is given to Node's own C runtime with `uv_open_osfhandle`, which
 * Node and Electron export for native addons, so the rest of the module reads,
 * writes, stats and closes it with `fs` exactly as on the other platforms.
 *
 * The contract is `native-calls.ts`'s: calls run on koffi's worker threads,
 * a failure is a `NativeCallError` whose `code` is the errno name Node would
 * use, and a returned descriptor is the caller's to close.
 */
import { win32 } from 'node:path'
import pLimit from 'p-limit'
import { retryRename } from '../utils/rename-retry'
import { settleAll } from './settle-all'
import * as fs from 'fs'
import {
  DARWIN_STAT_AT,
  MAX_CALLS_IN_FLIGHT,
  NativeCallError,
  type FileFacts,
  type FolderEntry,
  type NativeCalls,
  type NativeCallsLoad,
} from './native-calls'
import { noteStorageCall, type StorageCall } from './storage-observer'

/**
 * The open flags only Windows needs, beyond the seven Node defines there
 * (`O_RDONLY`, `O_WRONLY`, `O_RDWR`, `O_CREAT`, `O_EXCL`, `O_TRUNC`,
 * `O_APPEND`). Bits Node does not use, so they never mean anything to `fs`;
 * they are only ever passed to these calls.
 */
export const WINDOWS_OPEN_FLAGS = {
  O_DIRECTORY: 0x00100000,
  O_NOFOLLOW: 0x00200000,
  /** A handle that may only be looked at: no permission to read the file is needed, as with Linux's `O_PATH`. */
  LOOK_ONLY: 0x00400000,
  /** Refuse a link anywhere in the path (`OBJ_DONT_REPARSE`). */
  O_NOFOLLOW_ANY: 0x00800000,
} as const

// Access rights (winnt.h).
const DELETE = 0x00010000
const READ_CONTROL = 0x00020000
const SYNCHRONIZE = 0x00100000
const GENERIC_READ = 0x80000000
const GENERIC_WRITE = 0x40000000
const FILE_LIST_DIRECTORY = 0x0001
const FILE_APPEND_DATA = 0x0004
const FILE_TRAVERSE = 0x0020
const FILE_READ_ATTRIBUTES = 0x0080
const FILE_WRITE_ATTRIBUTES = 0x0100

// NtCreateFile dispositions and options.
const FILE_OPEN = 1
const FILE_CREATE = 2
const FILE_OPEN_IF = 3
const FILE_OVERWRITE = 4
const FILE_OVERWRITE_IF = 5
const FILE_DIRECTORY_FILE = 0x00000001
const FILE_SYNCHRONOUS_IO_NONALERT = 0x00000020
const FILE_NON_DIRECTORY_FILE = 0x00000040
const FILE_OPEN_REPARSE_POINT = 0x00200000
const SHARE_ALL = 0x7

// OBJECT_ATTRIBUTES.Attributes.
const OBJ_CASE_INSENSITIVE = 0x00000040
const OBJ_DONT_REPARSE = 0x00001000

// File attributes.
const FILE_ATTRIBUTE_READONLY = 0x0001
const FILE_ATTRIBUTE_DIRECTORY = 0x0010
const FILE_ATTRIBUTE_NORMAL = 0x0080
const FILE_ATTRIBUTE_REPARSE_POINT = 0x0400

// Information classes.
const FILE_FULL_DIRECTORY_INFORMATION = 2
const FILE_RENAME_INFORMATION = 10
const FILE_DISPOSITION_INFORMATION = 13
const FILE_ATTRIBUTE_TAG_INFORMATION = 35
const FILE_DISPOSITION_INFORMATION_EX = 64
const FILE_RENAME_INFORMATION_EX = 65
const FILE_STAT_INFORMATION = 68
const FILE_FS_VOLUME_INFORMATION = 1

// FILE_DISPOSITION_INFORMATION_EX and FILE_RENAME_INFORMATION_EX flags: the name goes at once, as on POSIX.
const DISPOSITION_DELETE = 0x01
const DISPOSITION_POSIX_SEMANTICS = 0x02
const DISPOSITION_IGNORE_READONLY_ATTRIBUTE = 0x10
const RENAME_REPLACE_IF_EXISTS = 0x01
const RENAME_POSIX_SEMANTICS = 0x02
const RENAME_IGNORE_READONLY_ATTRIBUTE = 0x40

const FSCTL_GET_REPARSE_POINT = 0x000900a8
const MAXIMUM_REPARSE_DATA_BUFFER_SIZE = 16 * 1024
/** The reparse tags of the three kinds of link: a symbolic link, a junction, and a link WSL made for Linux. */
const IO_REPARSE_TAG_SYMLINK = 0xa000000c
const IO_REPARSE_TAG_MOUNT_POINT = 0xa0000003
const IO_REPARSE_TAG_LX_SYMLINK = 0xa000001d
const LINK_TAGS = new Set([IO_REPARSE_TAG_SYMLINK, IO_REPARSE_TAG_MOUNT_POINT, IO_REPARSE_TAG_LX_SYMLINK])
const SYMLINK_FLAG_RELATIVE = 0x1

/** NTSTATUS values, as the signed 32-bit numbers the calls return. */
const STATUS_PENDING = 0x00000103
const STATUS_BUFFER_OVERFLOW = 0x80000005 | 0
const STATUS_NO_MORE_FILES = 0x80000006 | 0
const STATUS_NO_SUCH_FILE = 0xc000000f | 0

/** What each NTSTATUS a file call can fail with is called in Node's terms. Anything else is `UNKNOWN`. */
const ERRNO_OF_STATUS = new Map<number, string>([
  [0xc0000034 | 0, 'ENOENT'], // STATUS_OBJECT_NAME_NOT_FOUND
  [0xc000003a | 0, 'ENOENT'], // STATUS_OBJECT_PATH_NOT_FOUND
  [0xc0000056 | 0, 'ENOENT'], // STATUS_DELETE_PENDING: on its way out, already gone to anyone looking
  [STATUS_NO_SUCH_FILE, 'ENOENT'],
  [0xc0000035 | 0, 'EEXIST'], // STATUS_OBJECT_NAME_COLLISION
  [0xc0000022 | 0, 'EACCES'], // STATUS_ACCESS_DENIED
  [0xc0000121 | 0, 'EACCES'], // STATUS_CANNOT_DELETE
  [0xc0000279 | 0, 'EACCES'], // STATUS_IO_REPARSE_TAG_NOT_HANDLED: a link Windows cannot follow (a WSL-only one)
  [0xc0000043 | 0, 'EBUSY'], // STATUS_SHARING_VIOLATION
  [0xc000050b | 0, 'ELOOP'], // STATUS_REPARSE_POINT_ENCOUNTERED: OBJ_DONT_REPARSE met a link
  [0x8000002d | 0, 'ELOOP'], // STATUS_STOPPED_ON_SYMLINK
  [0xc0000101 | 0, 'ENOTEMPTY'], // STATUS_DIRECTORY_NOT_EMPTY
  [0xc00000ba | 0, 'EISDIR'], // STATUS_FILE_IS_A_DIRECTORY
  [0xc0000103 | 0, 'ENOTDIR'], // STATUS_NOT_A_DIRECTORY
  [0xc0000033 | 0, 'EINVAL'], // STATUS_OBJECT_NAME_INVALID
  [0xc000003b | 0, 'EINVAL'], // STATUS_OBJECT_PATH_SYNTAX_BAD
  [0xc000000d | 0, 'EINVAL'], // STATUS_INVALID_PARAMETER
  [0xc0000275 | 0, 'EINVAL'], // STATUS_NOT_A_REPARSE_POINT
  [0xc0000106 | 0, 'ENAMETOOLONG'], // STATUS_NAME_TOO_LONG
  [0xc000007f | 0, 'ENOSPC'], // STATUS_DISK_FULL
  [0xc0000008 | 0, 'EBADF'], // STATUS_INVALID_HANDLE
  [0xc0000024 | 0, 'EBADF'], // STATUS_OBJECT_TYPE_MISMATCH
  [0xc00000bb | 0, 'ENOTSUP'], // STATUS_NOT_SUPPORTED
  [0xc0000002 | 0, 'ENOSYS'], // STATUS_NOT_IMPLEMENTED
  [0xc0000003 | 0, 'ENOSYS'], // STATUS_INVALID_INFO_CLASS
  [0xc0000017 | 0, 'ENOMEM'], // STATUS_NO_MEMORY
  [0xc000009a | 0, 'ENOMEM'], // STATUS_INSUFFICIENT_RESOURCES
  [STATUS_PENDING, 'EAGAIN'], // only an asynchronous handle answers this; ours are all synchronous
])

function errnoOfStatus(status: number): string {
  return ERRNO_OF_STATUS.get(status) ?? 'UNKNOWN'
}

/** FILETIME (100 ns since 1601) to milliseconds since 1970, as Node reports file times. */
function filetimeMs(value: bigint): number {
  return Number(value) / 10_000 - 11_644_473_600_000
}

const FOLDER_BATCH_BYTES = 64 * 1024
/** `GetFinalPathNameByHandleW` takes a length in characters; the longest path Windows has. */
const PATH_MAX_CHARS = 32 * 1024
/** Where NTFS keeps a file removed with POSIX semantics while something still has it open. */
const POSIX_DELETED_FOLDER = '$Extend\\$Deleted\\'

type AsyncNative = { async: (...args: unknown[]) => void }
type SyncNative = (...args: unknown[]) => unknown

function invalidName(syscall: string): NativeCallError {
  return new NativeCallError(syscall, 'EINVAL', 0)
}

/**
 * A name these calls may be given: one name, or with `several`, names joined
 * by `/`. Never a `\`, which Windows reads as a separator the walk did not
 * see, never `:`, which names a stream inside a file, and never `.` or `..`:
 * the walk resolves those itself, and a kernel that did so would be resolving
 * them for us.
 */
function checkedName(syscall: string, name: string, several: boolean): string {
  if (name === '') return ''
  if (name.includes('\\') || name.includes(':') || name.includes('\0')) throw invalidName(syscall)
  const parts = name.split('/')
  if (parts.length > 1 && !several) throw invalidName(syscall)
  if (parts.some((part) => part === '' || part === '.' || part === '..')) throw invalidName(syscall)
  return parts.join('\\')
}

export async function bindWindows(): Promise<NativeCallsLoad> {
  if (process.arch !== 'x64' && process.arch !== 'arm64') return { ok: false, reason: `not built for Windows on ${process.arch}` }
  // Imported here: koffi throws on import where it has no native addon.
  const koffi = (await import('koffi')).default
  const ntdll = koffi.load('ntdll.dll')
  const kernel32 = koffi.load('kernel32.dll')
  // Node's own C runtime, where its file descriptors live: the executable running this, Node or Electron.
  const host = koffi.load(process.execPath)

  const fn = (library: typeof ntdll, declaration: string): AsyncNative => library.func(declaration) as unknown as AsyncNative
  const ntCreateFile = fn(ntdll, 'int32 NtCreateFile(_Out_ uint8_t *handle, uint32 access, void *attributes, _Out_ uint8_t *status, void *allocation, uint32 fileAttributes, uint32 share, uint32 disposition, uint32 options, void *ea, uint32 eaLength)')
  const ntClose = fn(ntdll, 'int32 NtClose(int64 handle)')
  const ntQueryInformationFile = fn(ntdll, 'int32 NtQueryInformationFile(int64 handle, _Out_ uint8_t *status, _Out_ uint8_t *info, uint32 length, uint32 infoClass)')
  const ntSetInformationFile = fn(ntdll, 'int32 NtSetInformationFile(int64 handle, _Out_ uint8_t *status, uint8_t *info, uint32 length, uint32 infoClass)')
  const ntQueryInformationByName = fn(ntdll, 'int32 NtQueryInformationByName(void *attributes, _Out_ uint8_t *status, _Out_ uint8_t *info, uint32 length, uint32 infoClass)')
  const ntQueryVolumeInformationFile = fn(ntdll, 'int32 NtQueryVolumeInformationFile(int64 handle, _Out_ uint8_t *status, _Out_ uint8_t *info, uint32 length, uint32 infoClass)')
  const ntQueryDirectoryFile = fn(ntdll, 'int32 NtQueryDirectoryFile(int64 handle, int64 event, void *apc, void *apcContext, _Out_ uint8_t *status, _Out_ uint8_t *info, uint32 length, uint32 infoClass, uint8 single, void *fileName, uint8 restart)')
  const ntFsControlFile = fn(ntdll, 'int32 NtFsControlFile(int64 handle, int64 event, void *apc, void *apcContext, _Out_ uint8_t *status, uint32 code, void *input, uint32 inputLength, _Out_ uint8_t *output, uint32 outputLength)')
  const getFinalPathNameByHandle = fn(kernel32, 'uint32 GetFinalPathNameByHandleW(int64 handle, _Out_ uint8_t *path, uint32 length, uint32 flags)')
  const uvGetOsfhandle = host.func('int64 uv_get_osfhandle(int fd)') as unknown as SyncNative
  const uvOpenOsfhandle = host.func('int uv_open_osfhandle(int64 handle)') as unknown as SyncNative

  let observer: ((call: string) => void) | null = null
  const limit = pLimit(MAX_CALLS_IN_FLIGHT)

  /** Make one native call on a worker thread and hand back what it returned. Queued as `native-calls.ts`'s are. */
  const callRaw = async (name: string, native: AsyncNative, args: unknown[], counted: StorageCall | null): Promise<number> => {
    const held = counted ? noteStorageCall(counted) : undefined
    if (held) await held
    return limit(() => {
      observer?.(name)
      return new Promise<number>((resolve, reject) => {
        native.async(...args, (error: Error | null, raw: number | bigint) => (error ? reject(error) : resolve(Number(raw))))
      })
    })
  }

  /** A call that answers with an NTSTATUS: a failure, unless listed in `tolerated`, is thrown. */
  const call = async (name: string, native: AsyncNative, args: unknown[], counted: StorageCall | null, tolerated: readonly number[] = []): Promise<number> => {
    const status = await callRaw(name, native, args, counted)
    if ((status < 0 || status === STATUS_PENDING) && !tolerated.includes(status)) throw new NativeCallError(name, errnoOfStatus(status), status)
    return status
  }

  /** The Windows handle behind one of Node's descriptors. */
  const handleOf = (fd: number): bigint => {
    const handle = BigInt(uvGetOsfhandle(fd) as number | bigint)
    if (handle === -1n || handle === 0n) throw new NativeCallError('uv_get_osfhandle', 'EBADF', 0)
    return handle
  }

  const closeHandle = (handle: bigint): Promise<void> => call('NtClose', ntClose, [handle], null).then(() => undefined)

  /** Give a handle to Node's C runtime: from here it is a descriptor `fs` reads, writes and closes. */
  const toDescriptor = async (handle: bigint): Promise<number> => {
    const fd = uvOpenOsfhandle(handle) as number
    if (fd < 0) {
      await closeHandle(handle).catch(() => {})
      throw new NativeCallError('uv_open_osfhandle', 'EMFILE', fd)
    }
    return fd
  }

  /**
   * `OBJECT_ATTRIBUTES` naming `name` under the folder handle `root`, in memory
   * of its own: it points at its `UNICODE_STRING`, which points at the name, so
   * neither can be a Node buffer that may move. 64-bit layout: the structure
   * (48 bytes), the string (16), then the name in UTF-16.
   */
  const objectAttributes = (root: bigint, name: string, attributes: number): { pointer: unknown; free: () => void } => {
    const nameBytes = Buffer.from(name, 'utf16le')
    if (nameBytes.length > 0xfffe) throw new NativeCallError('NtCreateFile', 'ENAMETOOLONG', 0)
    const size = 64 + nameBytes.length + 2
    // Electron disallows views over external memory. Encode a JS-owned
    // buffer into stable native storage before handing it to the worker.
    const memory = Buffer.alloc(size)
    const pointer = koffi.alloc('uint8', size)
    try {
      const base = koffi.address(pointer)
      memory.writeUInt32LE(48, 0)
      memory.writeBigUInt64LE(root, 8)
      memory.writeBigUInt64LE(base + 48n, 16)
      memory.writeUInt32LE(attributes, 24)
      memory.writeUInt16LE(nameBytes.length, 48)
      memory.writeUInt16LE(nameBytes.length, 50)
      memory.writeBigUInt64LE(base + 64n, 56)
      nameBytes.copy(memory, 64)
      koffi.encode(pointer, 'uint8', memory, size)
    } catch (error) {
      koffi.free(pointer)
      throw error
    }
    return { pointer, free: () => koffi.free(pointer) }
  }

  /** `NtCreateFile` of `name` under the folder `root`. The handle it returns is the caller's to close. */
  const createFile = async (
    syscall: string,
    root: bigint,
    name: string,
    open: { access: number; attributes: number; disposition: number; options: number; fileAttributes?: number },
    counted: StorageCall | null,
  ): Promise<bigint> => {
    const handle = Buffer.alloc(8)
    const status = Buffer.alloc(16)
    const attributes = objectAttributes(root, name, open.attributes)
    try {
      await call(syscall, ntCreateFile, [handle, open.access >>> 0, attributes.pointer, status, null, open.fileAttributes ?? 0, SHARE_ALL, open.disposition, open.options, null, 0], counted)
    } finally {
      attributes.free()
    }
    return handle.readBigUInt64LE(0)
  }

  const openAt: NativeCalls['openAt'] = async (dirFd, path, flags, mode, countAs) => {
    const C = fs.constants
    const refuseAny = (flags & WINDOWS_OPEN_FLAGS.O_NOFOLLOW_ANY) !== 0
    // Several names only where none of them may be a link: never a path resolved with links followed.
    const name = checkedName('openat', path === '.' ? '' : path, refuseAny)
    const creating = (flags & C.O_CREAT) !== 0
    const exclusive = creating && (flags & C.O_EXCL) !== 0
    const directory = (flags & WINDOWS_OPEN_FLAGS.O_DIRECTORY) !== 0
    const lookOnly = (flags & WINDOWS_OPEN_FLAGS.LOOK_ONLY) !== 0
    let attributes = OBJ_CASE_INSENSITIVE
    // A link at the final name, or anywhere with `O_NOFOLLOW_ANY`, is refused (`ELOOP`) instead of followed.
    if (refuseAny || flags & WINDOWS_OPEN_FLAGS.O_NOFOLLOW) attributes |= OBJ_DONT_REPARSE
    let options = FILE_SYNCHRONOUS_IO_NONALERT
    // An exclusive create never goes through a link at its name: whatever is there, link or not, is `EEXIST`.
    if (exclusive) options |= FILE_OPEN_REPARSE_POINT
    let access = SYNCHRONIZE | FILE_READ_ATTRIBUTES
    if (directory) {
      access |= FILE_LIST_DIRECTORY | FILE_TRAVERSE
      options |= FILE_DIRECTORY_FILE
    } else if (!lookOnly) {
      const accessMode = flags & 3
      if (accessMode === C.O_RDONLY || accessMode === C.O_RDWR) access |= GENERIC_READ | READ_CONTROL
      if (accessMode === C.O_WRONLY || accessMode === C.O_RDWR) {
        // Append-only rights put every write at the end, which is what `O_APPEND` asks.
        access |= FILE_WRITE_ATTRIBUTES | (flags & C.O_APPEND ? FILE_APPEND_DATA : GENERIC_WRITE)
        options |= FILE_NON_DIRECTORY_FILE
      }
    }
    const truncate = (flags & C.O_TRUNC) !== 0
    const disposition = exclusive ? FILE_CREATE : creating ? (truncate ? FILE_OVERWRITE_IF : FILE_OPEN_IF) : truncate ? FILE_OVERWRITE : FILE_OPEN
    // Windows has one permission bit: a mode without the owner's write bit makes the file read-only, as Node's `fs.open` does.
    const fileAttributes = creating ? ((mode ?? 0o666) & 0o200 ? FILE_ATTRIBUTE_NORMAL : FILE_ATTRIBUTE_READONLY) : 0
    const counted = countAs === undefined ? (lookOnly ? 'stat' : 'open') : countAs
    const handle = await createFile('openat', handleOf(dirFd), name, { access, attributes, disposition, options, fileAttributes }, counted)
    return toDescriptor(handle)
  }

  /** Open the entry `name` in the folder `dirFd` itself, a link as the link, for a change to the entry. */
  const openEntry = (syscall: string, dirFd: number, name: string, access: number, options: number, counted: StorageCall | null): Promise<bigint> =>
    createFile(syscall, handleOf(dirFd), checkedName(syscall, name, false), {
      access: access | SYNCHRONIZE | FILE_READ_ATTRIBUTES,
      attributes: OBJ_CASE_INSENSITIVE,
      disposition: FILE_OPEN,
      options: options | FILE_SYNCHRONOUS_IO_NONALERT | FILE_OPEN_REPARSE_POINT,
    }, counted)

  const attributesOf = async (handle: bigint): Promise<{ attributes: number; tag: number }> => {
    const info = Buffer.alloc(8)
    await call('NtQueryInformationFile', ntQueryInformationFile, [handle, Buffer.alloc(16), info, info.length, FILE_ATTRIBUTE_TAG_INFORMATION], null)
    return { attributes: info.readUInt32LE(0), tag: info.readUInt32LE(4) }
  }

  /** Set information on a handle, falling back to the older class where storage does not know the newer one (FAT, some network shares). */
  const setInformation = async (syscall: string, handle: bigint, newer: { info: Buffer; infoClass: number }, older: { info: Buffer; infoClass: number }): Promise<void> => {
    try {
      await call(syscall, ntSetInformationFile, [handle, Buffer.alloc(16), newer.info, newer.info.length, newer.infoClass], null)
    } catch (error) {
      if (!(error instanceof NativeCallError) || !['EINVAL', 'ENOTSUP', 'ENOSYS'].includes(error.code)) throw error
      await call(syscall, ntSetInformationFile, [handle, Buffer.alloc(16), older.info, older.info.length, older.infoClass], null)
    }
  }

  const readLinkAt: NativeCalls['readLinkAt'] = async (dirFd, name) => {
    const handle = await openEntry('readlinkat', dirFd, name, 0, 0, 'readlink')
    const data = Buffer.alloc(MAXIMUM_REPARSE_DATA_BUFFER_SIZE)
    try {
      await call('readlinkat', ntFsControlFile, [handle, 0n, null, null, Buffer.alloc(16), FSCTL_GET_REPARSE_POINT, null, 0, data, data.length], null)
    } finally {
      await closeHandle(handle)
    }
    return linkTargetOf(data)
  }

  const close: NativeCalls['close'] = (fd) => new Promise((resolve, reject) => fs.close(fd, (error) => (error ? reject(error) : resolve())))

  const mkdirAt: NativeCalls['mkdirAt'] = async (dirFd, name) => {
    const handle = await createFile('mkdirat', handleOf(dirFd), checkedName('mkdirat', name, false), {
      access: SYNCHRONIZE | FILE_LIST_DIRECTORY,
      attributes: OBJ_CASE_INSENSITIVE,
      disposition: FILE_CREATE,
      options: FILE_SYNCHRONOUS_IO_NONALERT | FILE_DIRECTORY_FILE | FILE_OPEN_REPARSE_POINT,
    }, 'mkdir')
    await closeHandle(handle)
  }

  const unlinkAt: NativeCalls['unlinkAt'] = async (dirFd, name, options) => {
    let handle: bigint
    if (options?.directory) {
      handle = await openEntry('unlinkat', dirFd, name, DELETE, FILE_DIRECTORY_FILE, 'unlink')
    } else {
      try {
        handle = await openEntry('unlinkat', dirFd, name, DELETE, FILE_NON_DIRECTORY_FILE, 'unlink')
      } catch (error) {
        // A junction or a link to a folder is a folder entry to Windows, and a link to POSIX: it is removed as the link.
        if (!(error instanceof NativeCallError) || error.code !== 'EISDIR') throw error
        handle = await openEntry('unlinkat', dirFd, name, DELETE, 0, null)
        const { attributes } = await attributesOf(handle).catch(async (looked: unknown) => {
          await closeHandle(handle).catch(() => {})
          throw looked
        })
        if (!(attributes & FILE_ATTRIBUTE_REPARSE_POINT)) {
          await closeHandle(handle)
          throw error
        }
      }
    }
    try {
      const newer = Buffer.alloc(4)
      newer.writeUInt32LE(DISPOSITION_DELETE | DISPOSITION_POSIX_SEMANTICS | DISPOSITION_IGNORE_READONLY_ATTRIBUTE)
      await setInformation('unlinkat', handle, { info: newer, infoClass: FILE_DISPOSITION_INFORMATION_EX }, { info: Buffer.from([1]), infoClass: FILE_DISPOSITION_INFORMATION })
    } finally {
      await closeHandle(handle)
    }
  }

  const renameAt: NativeCalls['renameAt'] = async (fromDirFd, fromName, toDirFd, toName) => {
    const target = Buffer.from(checkedName('renameat', toName, false), 'utf16le')
    const destinationFolder = handleOf(toDirFd)
    // FILE_RENAME_INFORMATION(_EX): flags (4), padding (4), the destination folder's handle (8), the name's length (4), the name.
    const information = (flags: number): Buffer => {
      const info = Buffer.alloc(Math.max(24, 20 + target.length))
      info.writeUInt32LE(flags, 0)
      info.writeBigUInt64LE(destinationFolder, 8)
      info.writeUInt32LE(target.length, 16)
      target.copy(info, 20)
      return info
    }
    // An indexer can briefly lock either name. Once opened, retain the staged
    // handle across publish retries so we never reopen a different file.
    const handle = await retryRename(() => openEntry('renameat', fromDirFd, fromName, DELETE, 0, 'rename'))
    try {
      await retryRename(() => setInformation(
        'renameat',
        handle,
        { info: information(RENAME_REPLACE_IF_EXISTS | RENAME_POSIX_SEMANTICS | RENAME_IGNORE_READONLY_ATTRIBUTE), infoClass: FILE_RENAME_INFORMATION_EX },
        // The older structure's first field is a one-byte "replace if it exists".
        { info: information(1), infoClass: FILE_RENAME_INFORMATION },
      ))
    } finally {
      await closeHandle(handle)
    }
  }

  const listFolder: NativeCalls['listFolder'] = async (dirFd) => {
    const handle = handleOf(dirFd)
    const entries: FolderEntry[] = []
    const buffer = Buffer.alloc(FOLDER_BATCH_BYTES)
    for (let restart = 1; ; restart = 0) {
      const status = await call('NtQueryDirectoryFile', ntQueryDirectoryFile, [handle, 0n, null, null, Buffer.alloc(16), buffer, buffer.length, FILE_FULL_DIRECTORY_INFORMATION, 0, null, restart], null, [STATUS_NO_MORE_FILES, STATUS_NO_SUCH_FILE])
      if (status === STATUS_NO_MORE_FILES || status === STATUS_NO_SUCH_FILE) return entries
      // FILE_FULL_DIR_INFORMATION: next entry's offset (4) … attributes at 56, name length at 60, the reparse tag
      // (in the EA size's place) at 64, the name from 68.
      for (let at = 0; ; ) {
        const next = buffer.readUInt32LE(at)
        const attributes = buffer.readUInt32LE(at + 56)
        const nameLength = buffer.readUInt32LE(at + 60)
        const tag = buffer.readUInt32LE(at + 64)
        const name = buffer.toString('utf16le', at + 68, at + 68 + nameLength)
        if (name !== '.' && name !== '..') entries.push({ name, kind: kindOf(attributes, tag) })
        if (next === 0) break
        at += next
      }
    }
  }

  const pathOf: NativeCalls['pathOf'] = async (fd) => {
    const buffer = Buffer.alloc(PATH_MAX_CHARS * 2)
    const length = await callRaw('GetFinalPathNameByHandleW', getFinalPathNameByHandle, [handleOf(fd), buffer, PATH_MAX_CHARS, 0], null)
    // 0 is a failure; a length past the buffer is a path longer than any Windows has.
    if (length === 0 || length >= PATH_MAX_CHARS) throw new NativeCallError('GetFinalPathNameByHandleW', 'ENOENT', 0)
    const location = buffer.toString('utf16le', 0, length * 2)
    const dosPath = location.startsWith('\\\\?\\UNC\\') ? `\\\\${location.slice(8)}`
      : location.startsWith('\\\\?\\') ? location.slice(4) : location
    // NTFS moves an unlinked name into volume metadata. A workspace can
    // legitimately contain folders with the same names further down its tree.
    const volumeRoot = win32.parse(dosPath).root
    if (dosPath.slice(volumeRoot.length).startsWith(POSIX_DELETED_FOLDER)) {
      throw new NativeCallError('GetFinalPathNameByHandleW', 'ENOENT', 0)
    }
    return dosPath
  }

  /**
   * What `path` under the folder `dirFd` is, without opening it: macOS's
   * `fstatat`, for the two ways this module asks (`NO_FOLLOW`, `NO_LINKS`).
   * Only identity comparisons need the volume serial number alongside the
   * file ID. Request it in parallel when the caller supplies its buffer.
   */
  const queryStat = async (dirFd: number, path: string, flags: number, volume?: Buffer) => {
    if (!(flags & (DARWIN_STAT_AT.NO_FOLLOW | DARWIN_STAT_AT.NO_LINKS))) throw invalidName('fstatat')
    const noLinks = (flags & DARWIN_STAT_AT.NO_LINKS) !== 0
    const name = checkedName('fstatat', path === '.' ? '' : path, noLinks)
    const folder = handleOf(dirFd)
    const info = Buffer.alloc(72)
    const attributes = objectAttributes(folder, name, OBJ_CASE_INSENSITIVE | (noLinks ? OBJ_DONT_REPARSE : 0))
    try {
      const query = call('fstatat', ntQueryInformationByName, [attributes.pointer, Buffer.alloc(16), info, info.length, FILE_STAT_INFORMATION], noLinks ? 'stat' : 'lstat')
      if (volume) {
        // The fixed part comes back even when the volume's label does not fit.
        await settleAll([
          query,
          call('NtQueryVolumeInformationFile', ntQueryVolumeInformationFile, [folder, Buffer.alloc(16), volume, volume.length, FILE_FS_VOLUME_INFORMATION], null, [STATUS_BUFFER_OVERFLOW]),
        ])
      } else {
        await query
      }
    } finally {
      attributes.free()
    }
    // FILE_STAT_INFORMATION: file id (8), creation (8), last access (8), last write (8), change (8), allocation (8),
    // end of file (8), attributes (4), reparse tag (4), links (4), access (4).
    const fileAttributes = info.readUInt32LE(56)
    return {
      kind: kindOf(fileAttributes, info.readUInt32LE(60)),
      size: Number(info.readBigInt64LE(48)),
      mtimeMs: filetimeMs(info.readBigInt64LE(24)),
      birthtimeMs: filetimeMs(info.readBigInt64LE(8)),
      // What Node reports on Windows: read-only or not, for everyone.
      mode: fileAttributes & FILE_ATTRIBUTE_READONLY ? 0o444 : 0o666,
      uid: 0,
      gid: 0,
      ino: Number(info.readBigUInt64LE(0)),
    } satisfies Omit<FileFacts, 'dev'>
  }

  const statAt: NonNullable<NativeCalls['statAt']> = async (dirFd, path, flags) => {
    const volume = Buffer.alloc(512)
    const facts = await queryStat(dirFd, path, flags, volume)
    return { ...facts, dev: volume.readUInt32LE(8) }
  }

  return {
    ok: true,
    calls: {
      platform: 'win32',
      openBeneathKernel: () => Promise.reject(new NativeCallError('openat', 'ENOSYS', 0)),
      openAt,
      readLinkAt,
      close,
      mkdirAt,
      unlinkAt,
      renameAt,
      listFolder,
      pathOf,
      LOOK_ONLY: WINDOWS_OPEN_FLAGS.LOOK_ONLY,
      statAt,
      statMetadataAt: queryStat,
      O_NOFOLLOW_ANY: WINDOWS_OPEN_FLAGS.O_NOFOLLOW_ANY,
      O_PATH: undefined,
      observe: (next) => {
        observer = next
      },
    },
  }
}

/** A directory entry's kind from its attributes: a reparse point that is a link is a link; any other is not a plain file or folder. */
function kindOf(attributes: number, tag: number): FileFacts['kind'] {
  if (attributes & FILE_ATTRIBUTE_REPARSE_POINT) return LINK_TAGS.has(tag >>> 0) ? 'link' : 'other'
  return attributes & FILE_ATTRIBUTE_DIRECTORY ? 'directory' : 'file'
}

/**
 * The target of a link, from its reparse data, in the form the walk follows:
 * `/`-separated and relative, or starting with `/` when it is absolute, which
 * the walk refuses. A junction is always absolute. A WSL link carries the
 * text Linux gave it. Anything that is not a link is `EINVAL`, as
 * `readlinkat` says of a file.
 */
export function linkTargetOf(data: Buffer): string {
  const tag = data.readUInt32LE(0) >>> 0
  const dataLength = data.readUInt16LE(4)
  const body = 8
  const absolute = (target: string): string => `/${target}`
  if (tag === IO_REPARSE_TAG_SYMLINK || tag === IO_REPARSE_TAG_MOUNT_POINT) {
    // Substitute name's offset and length, print name's offset and length (2 each), then a symbolic link's flags (4).
    const substituteOffset = data.readUInt16LE(body)
    const substituteLength = data.readUInt16LE(body + 2)
    const names = body + (tag === IO_REPARSE_TAG_SYMLINK ? 12 : 8)
    const target = data.toString('utf16le', names + substituteOffset, names + substituteOffset + substituteLength)
    const relative = tag === IO_REPARSE_TAG_SYMLINK && (data.readUInt32LE(body + 8) & SYMLINK_FLAG_RELATIVE) !== 0
    // Relative but rooted (`\x`) or on a drive (`C:x`) is not relative to the folder the link is in.
    if (!relative || target.startsWith('\\') || target.includes(':')) return absolute(target)
    return target.replace(/\\/g, '/')
  }
  if (tag === IO_REPARSE_TAG_LX_SYMLINK) {
    // A version (4), then the target as Linux wrote it, UTF-8.
    const target = data.toString('utf8', body + 4, body + dataLength)
    return target.includes('\\') || target.includes(':') ? absolute(target) : target
  }
  throw new NativeCallError('readlinkat', 'EINVAL', 0)
}
