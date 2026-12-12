/**
 * Which way this process keeps workspace file operations inside a workspace.
 * Decided once, the first time it is asked for, and never changed mid-call:
 *
 *   - `kernel`: the kernel refuses a path that leaves the folder, in the one
 *     call that opens it. Linux 5.6+ (`openat2`), macOS 15.4+.
 *   - `walk`:   the kernel has no such call (or a container blocks it), so a
 *     path is opened one folder at a time from the held root. Same result,
 *     more calls. Windows is always here: it has a call that refuses every
 *     link in a path, which is the one-call shortcut, but none that follows
 *     only the links that stay inside.
 *   - `path`:   the native calls are not available at all (a build without
 *     koffi, a Windows whose calls fail the self-test below). Operations go by path. `LocalFileOps` first checks
 *     where the path really leads and refuses one that leaves the workspace,
 *     so a link the agent planted is not followed; a link swapped in between
 *     that check and the operation still is. This is a fallback that keeps
 *     the app working, and off Windows it is reported, loudly, every time.
 */
import * as fs from 'fs'
import * as os from 'os'
import { captureException } from '@shared/lib/error-reporting'
import * as path from 'path'
import { DARWIN_STAT_AT, loadNativeCalls, NativeCallError, OPEN, type NativeCalls, type NativeCallsLoad } from './native-calls'
import { NO_SHORTCUTS, type ProvenShortcuts } from './open-beneath'

export type ConfinementTier = 'kernel' | 'walk' | 'path'

export type ConfinementState =
  | { tier: 'kernel' | 'walk'; reason: string; calls: NativeCalls; shortcuts: ProvenShortcuts }
  | {
      tier: 'path'
      reason: string
      calls: null
      /**
       * Whether a by-path operation first checks where its path really leads.
       * True whenever a machine is really on this tier. False only for a test
       * that forced the tier because it replaces `fs`, where the check's own
       * `realpath` calls would meet the fake.
       */
      checksLinks: boolean
    }

/**
 * Lowers the tier for the whole process: `walk` or `path`. For a host where
 * the chosen tier misbehaves, until a fix ships. It can only lower, never
 * claim a tier the machine does not have, and its use is reported like any
 * other fallback. Read from this process's own environment, which an agent
 * in its container cannot set.
 */
const OVERRIDE_VARIABLE = 'SUPERAGENT_WORKSPACE_CONFINEMENT'

const RANK: Record<ConfinementTier, number> = { path: 0, walk: 1, kernel: 2 }

export interface ConfinementReport {
  tier: ConfinementTier
  reason: string
}

interface ResolveDeps {
  load: () => Promise<NativeCallsLoad>
  report: (report: ConfinementReport) => void
  override?: string
}

/**
 * Establish that the kernel call confines here, by asking it for the one
 * thing it must refuse: a climb out of the folder. A kernel that does not
 * know the flag can ignore it and open the path, so an open that succeeds
 * proves nothing; only the refusal does.
 */
export async function probeConfinementTier(calls: NativeCalls, probeFolder: string = os.tmpdir()): Promise<{ tier: 'kernel' | 'walk'; reason: string }> {
  if (calls.platform === 'win32') return { tier: 'walk', reason: 'Windows has no call that follows only the links that stay inside a folder' }
  let folder: number
  try {
    folder = fs.openSync(probeFolder, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY)
  } catch (error) {
    // Nothing to ask the kernel about. The walk needs no such proof and confines just the same.
    return { tier: 'walk', reason: `no folder to probe the kernel call with (${error instanceof Error ? error.message : String(error)})` }
  }
  try {
    const opened = await calls.openBeneathKernel(folder, '..', fs.constants.O_RDONLY | fs.constants.O_DIRECTORY)
    await calls.close(opened)
    return { tier: 'walk', reason: 'the kernel opened a path that leaves the folder: it does not know the flag' }
  } catch (error) {
    if (error instanceof NativeCallError && error.code === 'EXDEV') return { tier: 'kernel', reason: 'the kernel refuses a path that leaves the folder' }
    // ENOSYS: no such call (Linux before 5.6). EPERM: a container's filter blocks it. EINVAL: flag unknown.
    const code = error instanceof NativeCallError ? error.code : String(error)
    return { tier: 'walk', reason: `the kernel call is not usable here (${code})` }
  } finally {
    fs.closeSync(folder)
  }
}

/**
 * Which one-call shortcuts this machine honours, each proven the way the tier
 * is: by asking for something the flag must refuse. A tiny folder is made for
 * the purpose, with a file reached through a link, and removed after.
 *
 * Only macOS has these flags. A flag is proven when the path through the link
 * is refused AND the same file by its plain path is still answered; anything
 * else (the link was followed, the plain path failed too, the folder could
 * not be made) leaves it unproven, and the slower way is used.
 */
export async function proveShortcuts(calls: NativeCalls, scratchParent: string = os.tmpdir()): Promise<ProvenShortcuts> {
  if (calls.platform === 'linux') return NO_SHORTCUTS
  let scratch: string | null = null
  let folder: number | null = null
  try {
    scratch = fs.mkdtempSync(path.join(scratchParent, 'workspace-confinement-probe-'))
    fs.mkdirSync(path.join(scratch, 'real'))
    fs.writeFileSync(path.join(scratch, 'real', 'file'), '')
    plantLink(scratch)
    folder = fs.openSync(scratch, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY)
    const heldFolder = folder
    const refused = (attempt: Promise<unknown>, code: string): Promise<boolean> =>
      attempt.then(
        (opened) => {
          if (typeof opened === 'number') fs.closeSync(opened)
          return false
        },
        (error: unknown) => error instanceof NativeCallError && error.code === code,
      )
    const answered = (attempt: Promise<unknown>): Promise<boolean> =>
      attempt.then(
        (opened) => {
          if (typeof opened === 'number') fs.closeSync(opened)
          return true
        },
        () => false,
      )
    const read = OPEN.O_RDONLY | OPEN.O_NONBLOCK
    const noLinks = calls.O_NOFOLLOW_ANY
    const statAt = calls.statAt
    return {
      openRefusingLinks:
        noLinks !== undefined &&
        (await refused(calls.openAt(heldFolder, 'link/file', read | noLinks, undefined, null), 'ELOOP')) &&
        (await answered(calls.openAt(heldFolder, 'real/file', read | noLinks, undefined, null))),
      statRefusingLinks:
        statAt !== undefined &&
        (await refused(statAt(heldFolder, 'link/file', DARWIN_STAT_AT.NO_LINKS), 'ELOOP')) &&
        (await answered(statAt(heldFolder, 'real/file', DARWIN_STAT_AT.NO_LINKS))),
      statBeneath:
        statAt !== undefined &&
        calls.platform === 'darwin' &&
        (await refused(statAt(heldFolder, '../', DARWIN_STAT_AT.BENEATH), 'EXDEV')) &&
        (await answered(statAt(heldFolder, 'link/file', DARWIN_STAT_AT.BENEATH))),
    }
  } catch {
    return NO_SHORTCUTS
  } finally {
    if (folder !== null) fs.closeSync(folder)
    if (scratch !== null) await removeProbeFolder(scratch)
  }
}

/** A transient Windows lock on the scratch directory must not poison the cached tier decision. */
async function removeProbeFolder(folder: string): Promise<void> {
  try {
    await fs.promises.rm(folder, { recursive: true, force: true, maxRetries: 3 })
  } catch {
    captureException(new Error('Could not remove workspace confinement probe directory'), {
      tags: { service: 'workspace-confinement' },
    })
  }
}

/**
 * `link`, in `scratch`, leading to the folder `real` beside it. A junction on
 * Windows, which any user may make; a symbolic link needs Developer Mode or an
 * administrator there.
 */
function plantLink(scratch: string): void {
  if (process.platform === 'win32') fs.symlinkSync(path.join(scratch, 'real'), path.join(scratch, 'link'), 'junction')
  else fs.symlinkSync('real', path.join(scratch, 'link'))
}

/**
 * Windows only: that every call this module makes works here, and that a link
 * is refused where it must be. These calls have no kernel probe to stand on,
 * and Windows answers differently by version and by file system, so they are
 * tried once, on a scratch folder, before anything relies on them. Null when
 * all is well; otherwise what failed, and the process stays on the `path`
 * tier.
 */
export async function proveWindowsCalls(calls: NativeCalls, scratchParent: string = os.tmpdir()): Promise<string | null> {
  let scratch: string | null = null
  const opened: number[] = []
  const step = async <T>(what: string, attempt: () => Promise<T>): Promise<T> => {
    try {
      return await attempt()
    } catch (error) {
      throw new Error(`${what}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  const expect = (what: string, holds: boolean): void => {
    if (!holds) throw new Error(what)
  }
  try {
    scratch = fs.mkdtempSync(path.join(scratchParent, 'workspace-confinement-windows-'))
    fs.mkdirSync(path.join(scratch, 'real'))
    fs.writeFileSync(path.join(scratch, 'real', 'file'), 'old')
    plantLink(scratch)
    const root = fs.openSync(scratch, fs.constants.O_RDONLY)
    opened.push(root)
    const folderFlags = OPEN.O_RDONLY | OPEN.O_DIRECTORY | OPEN.O_NOFOLLOW
    const linkOpen = await calls.openAt(root, 'link', folderFlags).then(
      (fd) => (opened.push(fd), 'opened'),
      (error: unknown) => (error instanceof NativeCallError ? error.code : String(error)),
    )
    expect(`a link at the name is refused (got ${linkOpen})`, linkOpen === 'ELOOP')
    const real = await step('open a folder', () => calls.openAt(root, 'real', folderFlags))
    opened.push(real)
    const staged = await step('create a file', () => calls.openAt(real, 'staged', OPEN.O_WRONLY | OPEN.O_CREAT | OPEN.O_EXCL | OPEN.O_NOFOLLOW, 0o666))
    try {
      fs.writeSync(staged, 'new')
    } finally {
      fs.closeSync(staged)
    }
    await step('rename over a file', () => calls.renameAt(real, 'staged', real, 'file'))
    expect('the renamed file has the new contents', fs.readFileSync(path.join(scratch, 'real', 'file'), 'utf8') === 'new')
    await step('make a folder', () => calls.mkdirAt(real, 'sub', 0o777))
    await step('remove a folder', () => calls.unlinkAt(real, 'sub', { directory: true }))
    const listed = await step('list a folder', () => calls.listFolder(root))
    expect('the listing names the folder and the link', listed.some((entry) => entry.name === 'real' && entry.kind === 'directory') && listed.some((entry) => entry.name === 'link' && entry.kind === 'link'))
    const target = await step('read a link', () => calls.readLinkAt(root, 'link'))
    expect('a junction reads as absolute', target.startsWith('/'))
    const facts = await step('look at a link', () => calls.statAt!(root, 'link', DARWIN_STAT_AT.NO_FOLLOW))
    expect('a link is looked at as the link', facts.kind === 'link')
    const where = await step('locate a folder', () => calls.pathOf(real))
    expect('a folder is located where it is', where.toLowerCase() === fs.realpathSync.native(path.join(scratch, 'real')).toLowerCase())
    await step('remove a link', () => calls.unlinkAt(root, 'link'))
    expect('removing a link leaves its target', fs.existsSync(path.join(scratch, 'real', 'file')))
    return null
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  } finally {
    for (const fd of opened.reverse()) {
      try {
        fs.closeSync(fd)
      } catch {
        // Already closed.
      }
    }
    if (scratch !== null) await removeProbeFolder(scratch)
  }
}

/** Decide the tier from what loads and what the probe says. Reports anything short of `kernel`. */
export async function resolveConfinement(deps: ResolveDeps): Promise<ConfinementState> {
  const override = deps.override
  if (override === 'path') {
    const state: ConfinementState = { tier: 'path', reason: `${OVERRIDE_VARIABLE}=path`, calls: null, checksLinks: true }
    deps.report({ tier: state.tier, reason: state.reason })
    return state
  }
  const loaded = await deps.load()
  let state: ConfinementState
  const windowsFailure = loaded.ok && loaded.calls.platform === 'win32' ? await proveWindowsCalls(loaded.calls) : null
  if (!loaded.ok) {
    state = { tier: 'path', reason: loaded.reason, calls: null, checksLinks: true }
  } else if (windowsFailure !== null) {
    state = { tier: 'path', reason: `a Windows file call does not work here: ${windowsFailure}`, calls: null, checksLinks: true }
  } else {
    state = { ...(await probeConfinementTier(loaded.calls)), calls: loaded.calls, shortcuts: await proveShortcuts(loaded.calls) }
  }
  if (override === 'walk' && state.tier === 'kernel') state = lowered(state, 'walk', `${OVERRIDE_VARIABLE}=walk`)
  // A Mac on the walk tier without its one-call flag opens every path folder by folder: worth knowing about.
  if (state.tier === 'walk' && state.calls.platform !== 'linux' && !state.shortcuts.openRefusingLinks) {
    state = { ...state, reason: `${state.reason}; and no one-call open that refuses links` }
  }
  if (state.tier !== 'kernel' && !isBestTierOnWindows(state)) deps.report({ tier: state.tier, reason: state.reason })
  return state
}

/** Windows at its best: the walk, with the one-call shortcut. Nothing to report. */
function isBestTierOnWindows(state: ConfinementState): boolean {
  return state.tier === 'walk' && state.calls.platform === 'win32' && state.shortcuts.openRefusingLinks
}

function lowered(state: ConfinementState, tier: 'walk' | 'path', reason: string): ConfinementState {
  if (tier === 'path' || !state.calls) return { tier: 'path', reason, calls: null, checksLinks: true }
  return { tier: 'walk', reason, calls: state.calls, shortcuts: state.shortcuts }
}

/**
 * Said once per process. Without the native calls a link swapped in while
 * the host works is followed again, and nothing else would show it: the app
 * works either way.
 */
function reportTier(report: ConfinementReport): void {
  const facts = { tier: report.tier, reason: report.reason, platform: process.platform, arch: process.arch, osRelease: os.release() }
  console.warn('[workspace-confinement] not on the kernel tier', facts)
  captureException(new Error(`Workspace confinement is on the ${report.tier} tier: ${report.reason}`), {
    tags: { service: 'workspace-confinement', tier: report.tier, platform: process.platform, arch: process.arch },
    extra: { reason: report.reason, osRelease: os.release() },
  })
}

let resolved: Promise<ConfinementState> | null = null
let forced: ConfinementTier | null = null
let forcedWithoutShortcuts = false
let forcedPathChecksLinks = false

/** The tier this process uses, and the native calls when it has them. */
export async function workspaceConfinement(): Promise<ConfinementState> {
  // Asked to go by path: nothing is loaded and nothing is probed. A test that replaces `fs` relies on this,
  // since the probe opens a real folder.
  if (forced === 'path') return forcedPathChecksLinks ? FORCED_TO_CHECKED_PATH : FORCED_TO_PATH
  resolved ??= resolveConfinement({ load: loadNativeCalls, report: reportTier, override: process.env[OVERRIDE_VARIABLE] }).then((state) => {
    if (state.tier === 'kernel' || isBestTierOnWindows(state)) console.info(`[workspace-confinement] ${state.tier} tier`)
    return state
  })
  let state = await resolved
  if (forced && RANK[forced] < RANK[state.tier]) state = lowered(state, forced as 'walk' | 'path', 'forced by a test')
  if (forcedWithoutShortcuts && state.calls) state = { ...state, shortcuts: NO_SHORTCUTS }
  return state
}

const FORCED_TO_PATH: ConfinementState = { tier: 'path', reason: 'forced by a test', calls: null, checksLinks: false }
const FORCED_TO_CHECKED_PATH: ConfinementState = { tier: 'path', reason: 'forced by a test', calls: null, checksLinks: true }

/**
 * Run on a lower tier than the machine offers, so a test can exercise it.
 * Null undoes it. `withoutShortcuts` also drops the one-call shortcuts, which
 * is a Mac whose kernel knows none of the flags: every open is the full walk.
 * `path` forced this way does not check links, for the tests that replace
 * `fs`; `checkingLinks` makes it the `path` tier a real machine runs.
 */
export function forceWorkspaceConfinementTierForTests(
  tier: ConfinementTier | null,
  options: { withoutShortcuts?: boolean; checkingLinks?: boolean } = {},
): void {
  forced = tier
  forcedWithoutShortcuts = tier !== null && options.withoutShortcuts === true
  forcedPathChecksLinks = tier === 'path' && options.checkingLinks === true
}

export function resetWorkspaceConfinementForTests(): void {
  forced = null
  forcedWithoutShortcuts = false
  forcedPathChecksLinks = false
}
