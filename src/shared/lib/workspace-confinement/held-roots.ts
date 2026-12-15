/**
 * The workspace folders this process holds open. Every confined operation
 * starts from a held folder, so a workspace's root is opened once and kept:
 * opening it again for each operation would be an extra call each time.
 *
 * The root is the one path here that is opened by name. That is sound because
 * it is not the agent's to change: it is where the workspace is mounted from,
 * above anything the container can reach.
 *
 * A descriptor number is reused by the operating system as soon as it is
 * closed. Closing a root while an operation still uses its number would point
 * that operation at whatever file gets the number next, possibly another
 * workspace's root. So a root is counted in and out by its users, and closed
 * only when it has been retired (replaced, released, or pushed out by the
 * cap) and the last user has left.
 */
import * as fs from 'fs'
import { noteStorageCall } from './storage-observer'

interface HeldRoot {
  fd: number
  users: number
  retired: boolean
  lastUsed: number
  /** The root's real location, asked for once. */
  realPath?: Promise<string>
}

/** More held roots than this and the least recently used idle one is closed. One descriptor per workspace in use. */
const MAX_HELD_ROOTS = 256

const held = new Map<string, HeldRoot>()
let clock = 0

async function openFolder(root: string): Promise<number | null> {
  const held = noteStorageCall('open')
  if (held) await held
  return new Promise((resolve, reject) =>
    fs.open(root, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY, (error, fd) => {
      if (!error) return resolve(fd)
      // A workspace that has no folder yet (nothing written) or whose place is taken by a file: no root to hold.
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return resolve(null)
      reject(error)
    }),
  )
}

function closeWhenIdle(entry: HeldRoot): void {
  if (entry.retired && entry.users === 0) fs.close(entry.fd, () => {})
}

function retire(root: string, entry: HeldRoot): void {
  if (held.get(root) === entry) held.delete(root)
  entry.retired = true
  closeWhenIdle(entry)
}

function trim(): void {
  if (held.size <= MAX_HELD_ROOTS) return
  const idle = [...held.entries()].filter(([, entry]) => entry.users === 0).sort((a, b) => a[1].lastUsed - b[1].lastUsed)
  for (const [root, entry] of idle.slice(0, held.size - MAX_HELD_ROOTS)) retire(root, entry)
}

/** Opens in flight, by root: operations that start together on a workspace not yet held share one open. */
const opening = new Map<string, Promise<HeldRoot | null>>()

function openRoot(root: string): Promise<HeldRoot | null> {
  let pending = opening.get(root)
  if (!pending) {
    pending = openFolder(root)
      .then((fd) => {
        if (fd === null) return null
        const entry: HeldRoot = { fd, users: 0, retired: false, lastUsed: 0 }
        held.set(root, entry)
        trim()
        return entry
      })
      .finally(() => opening.delete(root))
    opening.set(root, pending)
  }
  return pending
}

/**
 * True when the folder behind `fd` is no longer the folder at `root`: deleted,
 * or deleted and another made in its place. Linux says so on the descriptor
 * (nothing links to a deleted folder). macOS keeps reporting links to it, so
 * there the folder now at `root` is compared with the one held; that is a
 * lookup by path, made only after an operation has already missed.
 */
async function noLongerTheRoot(fd: number, root: string): Promise<boolean> {
  const heldStat = await new Promise<fs.Stats | null>((resolve) => fs.fstat(fd, (error, stat) => resolve(error ? null : stat)))
  if (!heldStat) return false
  if (heldStat.nlink === 0) return true
  if (process.platform === 'linux') return false
  // Not told to the storage observer. Its counts stand for network storage, whose hosts run Linux and get
  // their answer from the descriptor above; this look is macOS's, on a miss, at a folder of our own.
  const current = await new Promise<fs.Stats | null>((resolve) => fs.stat(root, (error, stat) => resolve(error ? null : stat)))
  return !current || current.ino !== heldStat.ino || current.dev !== heldStat.dev
}

export interface RootInUse {
  fd: number
  /** The root's real location, with no link left in it: what a path the kernel reports is relative to. */
  realPath(locate: (fd: number) => Promise<string>): Promise<string>
}

/**
 * Run `run` with the root folder at `root` held open. `whenMissing` answers
 * instead when there is no such folder.
 *
 * `isAbsence` says which of `run`'s failures mean "not there". After one of
 * those the root is checked: a workspace deleted and made again leaves the
 * held root pointing at the deleted folder, where everything is missing. In
 * that case the new folder is opened and `run` is called once more.
 */
export async function withHeldRoot<T>(
  root: string,
  run: (root: RootInUse) => Promise<T>,
  whenMissing: () => T | Promise<T>,
  isAbsence: (error: unknown) => boolean,
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const entry = held.get(root) ?? (await openRoot(root))
    if (!entry) return whenMissing()
    const inUse = entry
    inUse.users++
    inUse.lastUsed = ++clock
    try {
      return await run({
        fd: inUse.fd,
        realPath: (locate) => (inUse.realPath ??= locate(inUse.fd)),
      })
    } catch (error) {
      if (attempt === 0 && isAbsence(error) && (await noLongerTheRoot(inUse.fd, root))) {
        retire(root, inUse)
        continue
      }
      throw error
    } finally {
      inUse.users--
      closeWhenIdle(inUse)
    }
  }
}

/** Stop holding `root`: its workspace is gone or no longer in use here. Closed once its last user leaves. */
export function releaseHeldRoot(root: string): void {
  const entry = held.get(root)
  if (entry) retire(root, entry)
}

/** Stop holding every root: every workspace is being removed (a factory reset). Each is closed once its last user leaves. */
export function releaseAllHeldRoots(): void {
  for (const [root, entry] of [...held.entries()]) retire(root, entry)
}

/** How many roots are held, for tests. */
export function heldRootCountForTests(): number {
  return held.size
}

/** Stop holding every root. An idle one is closed before this returns, so a test can count open files right after. */
export function releaseAllHeldRootsForTests(): void {
  for (const [root, entry] of [...held.entries()]) {
    held.delete(root)
    entry.retired = true
    if (entry.users === 0) fs.closeSync(entry.fd)
  }
}
