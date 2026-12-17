/**
 * Open a path under a held folder so that it cannot land outside it, whatever
 * links are on the way and whenever they were put there.
 *
 * On the `kernel` tier that is one call the kernel enforces. On the `walk`
 * tier, where the kernel has no such call, the path is opened one name at a
 * time: each step is a single name under a folder already held open, with
 * "do not follow a link". The kernel never resolves more than one name, so
 * there is no stretch of path left for anyone to swap. A link met on the way
 * is read and followed by hand, which is where the rule is applied: a
 * relative target continues from the folder the link is in, `..` steps back
 * up our own list of held folders and never above the root, and an absolute
 * target is refused. That is what the kernel tier allows too, so a link
 * behaves the same on both.
 *
 * The walk is the approach of `openclaw/fs-safe` (MIT, `native/src/
 * linux_open.rs`), without its re-check of every folder's identity after the
 * walk. That re-check guards against a folder being moved out of the root
 * mid-walk. The root here is an agent's workspace, mounted into a container
 * that sees nothing else: the agent can rename a folder only to somewhere
 * inside the workspace, so a folder we hold cannot leave it. If the root is
 * ever something a peer can move folders out of, that assumption is gone and
 * the re-check is needed.
 *
 * Every refusal is `EXDEV`, a missing name `ENOENT`, a link loop `ELOOP`, on
 * both tiers and every platform.
 *
 * Windows runs the walk, with `OBJ_DONT_REPARSE` as its one-call shortcut.
 * A junction's target is always absolute, so a junction is refused wherever
 * it points, as an absolute symbolic link is everywhere.
 */
import * as fs from 'fs'
import { DARWIN_STAT_AT, factsOf, NativeCallError, OPEN, type FileFacts, type FileMetadata, type NativeCalls } from './native-calls'
import type { StorageCall } from './storage-observer'

/** The most links one open follows before it is called a loop. Linux's own limit. */
const MAX_LINKS_FOLLOWED = 40

/**
 * The one-call shortcuts this machine has been shown to honour (`tier.ts`
 * proves each by asking for something it must refuse). A flag the kernel does
 * not know may be ignored, and an ignored flag follows the link it was meant
 * to refuse. So each is used only when proven; unproven, or simply not said,
 * means the slower way that needs no flag.
 */
export interface ProvenShortcuts {
  /** macOS `O_NOFOLLOW_ANY`: open a path, refused if there is a link anywhere in it. */
  openRefusingLinks: boolean
  /** macOS `AT_SYMLINK_NOFOLLOW_ANY`: the same for a look at a path. */
  statRefusingLinks: boolean
  /** macOS `AT_RESOLVE_BENEATH`: look at a path, refused if it leaves the folder. */
  statBeneath: boolean
}

export const NO_SHORTCUTS: ProvenShortcuts = { openRefusingLinks: false, statRefusingLinks: false, statBeneath: false }

export interface Beneath {
  tier: 'kernel' | 'walk'
  calls: NativeCalls
  /** Left out, no shortcut is taken. */
  shortcuts?: ProvenShortcuts
}

let walkStepHook: (() => void) | null = null

/** Called before each step of a walk, so a test can change the tree between two steps. */
export function setWalkStepHookForTests(hook: (() => void) | null): void {
  walkStepHook = hook
}

function refused(syscall: string): NativeCallError {
  return new NativeCallError(syscall, 'EXDEV', 0)
}

function codeOf(error: unknown): string | undefined {
  return error instanceof NativeCallError ? error.code : undefined
}

/**
 * Open `relativePath` under the folder `rootFd`. `flags` and `mode` are
 * `open(2)`'s. The returned descriptor is the caller's to close. `''` is the
 * root itself.
 */
export async function openBeneath(
  beneath: Beneath,
  rootFd: number,
  relativePath: string,
  flags: number,
  mode?: number,
  /** What the open of the path itself is counted as by the storage observer; see `NativeCalls.openAt`. */
  countAs?: StorageCall | null,
): Promise<number> {
  // Both kernels refuse an absolute path; said here so every tier answers the same way without a call.
  if (relativePath.startsWith('/')) throw refused('openat')
  const target = relativePath === '' ? '.' : relativePath
  if (beneath.tier === 'kernel') return beneath.calls.openBeneathKernel(rootFd, target, flags, mode, countAs)
  return openByWalking(beneath.calls, rootFd, target, flags, mode, countAs, beneath.shortcuts?.openRefusingLinks === true)
}

/**
 * What `relativePath` under the folder `rootFd` is: `stat`, confined the same
 * way an open is. Follows a link that stays inside; a path that leads out is
 * `EXDEV`. Needs no permission to read the file itself, as a plain `stat`
 * does not.
 */
export async function statBeneath(beneath: Beneath, rootFd: number, relativePath: string): Promise<FileMetadata> {
  if (relativePath.startsWith('/')) throw refused('fstatat')
  const { calls } = beneath
  const target = relativePath === '' ? '.' : relativePath
  const statAt = calls.statMetadataAt ?? calls.statAt
  if (statAt) {
    // macOS looks without opening: one call, and no read permission needed.
    if (beneath.tier === 'kernel' && beneath.shortcuts?.statBeneath) return statAt(rootFd, target, DARWIN_STAT_AT.BENEATH)
    if (beneath.tier === 'walk' && beneath.shortcuts?.statRefusingLinks && !target.split('/').includes('..')) {
      try {
        // No link on the way and none at the end: it is what it says, and it is inside.
        const facts = await statAt(rootFd, target, DARWIN_STAT_AT.NO_LINKS)
        if (facts.kind !== 'link') return facts
      } catch (error) {
        if (codeOf(error) !== 'ELOOP') throw error
      }
    }
  }
  let fd: number
  try {
    fd = await openBeneath(beneath, rootFd, relativePath, calls.LOOK_ONLY)
  } catch (error) {
    // macOS cannot open a file this process may not read, even only to look at it. Its folder can be
    // opened, though, and the file looked at by its one name in it, with a flag every macOS has.
    // A link at that name is left as the refusal it was: following it by hand is not worth a third way.
    // The same goes for what cannot be opened at all, such as a socket.
    const unopenable = ['EACCES', 'EOPNOTSUPP', 'ENOTSUP', 'ENXIO'].includes(codeOf(error) ?? '')
    if (!calls.statAt || !unopenable || target === '.') throw error
    const cut = target.lastIndexOf('/')
    const folder = await openBeneath(beneath, rootFd, cut === -1 ? '' : target.slice(0, cut), OPEN.O_RDONLY | OPEN.O_DIRECTORY).catch(() => {
      throw error
    })
    try {
      const facts = await calls.statAt(folder, target.slice(cut + 1), DARWIN_STAT_AT.NO_FOLLOW)
      if (facts.kind === 'link') throw error
      return facts
    } finally {
      await calls.close(folder)
    }
  }
  try {
    return factsOf(await fstat(fd))
  } finally {
    await calls.close(fd)
  }
}

/**
 * What the entry `name` in the held folder `dirFd` is, itself: a link is
 * reported as a link, never followed. One name, so there is nothing to confine.
 */
export async function statName(calls: NativeCalls, dirFd: number, name: string): Promise<FileFacts> {
  if (name === '' || name.includes('/')) throw new NativeCallError('fstatat', 'EINVAL', 0)
  if (calls.statAt) return calls.statAt(dirFd, name, DARWIN_STAT_AT.NO_FOLLOW)
  const fd = await calls.openAt(dirFd, name, calls.LOOK_ONLY | OPEN.O_NOFOLLOW)
  try {
    return factsOf(await fstat(fd))
  } finally {
    await calls.close(fd)
  }
}

function fstat(fd: number): Promise<fs.Stats> {
  return new Promise((resolve, reject) => fs.fstat(fd, (error, stat) => (error ? reject(error) : resolve(stat))))
}

async function openByWalking(
  calls: NativeCalls,
  rootFd: number,
  target: string,
  flags: number,
  mode: number | undefined,
  countAs: StorageCall | null | undefined,
  openRefusingLinks: boolean,
): Promise<number> {
  const parts = target.split('/').filter((part) => part !== '' && part !== '.')
  // One call when the platform can refuse every link in a path at once and the
  // path does not climb: the common case, a path with no link in it.
  if (openRefusingLinks && calls.O_NOFOLLOW_ANY !== undefined && !parts.includes('..')) {
    try {
      return await calls.openAt(rootFd, parts.length === 0 ? '.' : parts.join('/'), flags | calls.O_NOFOLLOW_ANY, mode, countAs)
    } catch (error) {
      // ELOOP: there is a link somewhere in it. Find out where it leads, step by step.
      if (codeOf(error) !== 'ELOOP') throw error
    }
  }

  // Folders held open on the way down, the root first. The root is the caller's; the rest are ours to close.
  const held: number[] = [rootFd]
  const todo = [...parts]
  let linksFollowed = 0
  try {
    if (todo.length === 0) return await calls.openAt(rootFd, '.', flags | OPEN.O_NOFOLLOW, mode, countAs)
    for (;;) {
      const name = todo.shift()
      if (name === undefined) throw new NativeCallError('openat', 'ENOENT', 0)
      const parent = held[held.length - 1]!
      if (name === '..') {
        // Back up our own list, never the kernel's idea of a parent: above the root is outside.
        if (held.length === 1) throw refused('openat')
        await calls.close(held.pop()!)
        if (todo.length === 0) return await calls.openAt(held[held.length - 1]!, '.', flags | OPEN.O_NOFOLLOW, mode)
        continue
      }
      walkStepHook?.()
      const last = todo.length === 0
      const stepFlags = last ? flags | OPEN.O_NOFOLLOW : OPEN.O_RDONLY | OPEN.O_DIRECTORY | OPEN.O_NOFOLLOW
      let opened: number
      try {
        opened = await calls.openAt(parent, name, stepFlags, last ? mode : undefined, last ? countAs : undefined)
      } catch (error) {
        const link = await linkTarget(calls, parent, name, error)
        if (link === null) throw error
        if (++linksFollowed > MAX_LINKS_FOLLOWED) throw new NativeCallError('openat', 'ELOOP', 0)
        if (link.startsWith('/')) throw refused('readlinkat')
        todo.unshift(...link.split('/').filter((part) => part !== '' && part !== '.'))
        if (todo.length === 0) return await calls.openAt(parent, '.', flags | OPEN.O_NOFOLLOW, mode)
        continue
      }
      if (!last) {
        held.push(opened)
        continue
      }
      // A path-only handle opens the link itself instead of refusing it: look, and follow it by hand.
      if (calls.O_PATH !== undefined && flags & calls.O_PATH && fs.fstatSync(opened).isSymbolicLink()) {
        await calls.close(opened)
        const link = await calls.readLinkAt(parent, name)
        if (++linksFollowed > MAX_LINKS_FOLLOWED) throw new NativeCallError('openat', 'ELOOP', 0)
        if (link.startsWith('/')) throw refused('readlinkat')
        todo.unshift(...link.split('/').filter((part) => part !== '' && part !== '.'))
        if (todo.length === 0) return await calls.openAt(parent, '.', flags | OPEN.O_NOFOLLOW, mode)
        continue
      }
      return opened
    }
  } finally {
    for (const fd of held.slice(1)) await calls.close(fd).catch(() => {})
  }
}

/**
 * The target of `name` when the open failed because `name` is a link; null
 * when it failed for any other reason. The kernels disagree on how a refused
 * link is reported (`ELOOP`, `ENOTDIR`, `EMLINK`), so the name is asked
 * directly: only a link has a target to read.
 */
async function linkTarget(calls: NativeCalls, parent: number, name: string, openError: unknown): Promise<string | null> {
  const code = codeOf(openError)
  if (code !== 'ELOOP' && code !== 'ENOTDIR' && code !== 'EMLINK') return null
  try {
    return await calls.readLinkAt(parent, name)
  } catch {
    return null
  }
}
