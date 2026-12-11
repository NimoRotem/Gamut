/**
 * Which way this process keeps workspace file operations inside a workspace.
 * Decided once, the first time it is asked for, and never changed mid-call:
 *
 *   - `kernel`: the kernel refuses a path that leaves the folder, in the one
 *     call that opens it. Linux 5.6+ (`openat2`), macOS 15.4+.
 *   - `walk`:   the kernel has no such call (or a container blocks it), so a
 *     path is opened one folder at a time from the held root. Same result,
 *     more calls.
 *   - `path`:   the native calls are not available at all (Windows, a build
 *     without koffi). Operations go by path. `LocalFileOps` first checks
 *     where the path really leads and refuses one that leaves the workspace,
 *     so a link the agent planted is not followed; a link swapped in between
 *     that check and the operation still is. This is a fallback that keeps
 *     the app working, and off Windows it is reported, loudly, every time.
 */
import * as fs from 'fs'
import * as os from 'os'
import { captureException } from '@shared/lib/error-reporting'
import * as path from 'path'
import { DARWIN_STAT_AT, loadNativeCalls, NativeCallError, type NativeCalls, type NativeCallsLoad } from './native-calls'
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
  if (calls.platform !== 'darwin') return NO_SHORTCUTS
  let scratch: string | null = null
  let folder: number | null = null
  try {
    scratch = fs.mkdtempSync(path.join(scratchParent, 'workspace-confinement-probe-'))
    fs.mkdirSync(path.join(scratch, 'real'))
    fs.writeFileSync(path.join(scratch, 'real', 'file'), '')
    fs.symlinkSync('real', path.join(scratch, 'link'))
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
    const read = fs.constants.O_RDONLY | fs.constants.O_NONBLOCK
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
        (await refused(statAt(heldFolder, '../', DARWIN_STAT_AT.BENEATH), 'EXDEV')) &&
        (await answered(statAt(heldFolder, 'link/file', DARWIN_STAT_AT.BENEATH))),
    }
  } catch {
    return NO_SHORTCUTS
  } finally {
    if (folder !== null) fs.closeSync(folder)
    if (scratch !== null) fs.rmSync(scratch, { recursive: true, force: true })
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
  if (!loaded.ok) {
    state = { tier: 'path', reason: loaded.reason, calls: null, checksLinks: true }
  } else {
    state = { ...(await probeConfinementTier(loaded.calls)), calls: loaded.calls, shortcuts: await proveShortcuts(loaded.calls) }
  }
  if (override === 'walk' && state.tier === 'kernel') state = lowered(state, 'walk', `${OVERRIDE_VARIABLE}=walk`)
  // A Mac on the walk tier without its one-call flag opens every path folder by folder: worth knowing about.
  if (state.tier === 'walk' && state.calls.platform === 'darwin' && !state.shortcuts.openRefusingLinks) {
    state = { ...state, reason: `${state.reason}; and no one-call open that refuses links` }
  }
  if (state.tier !== 'kernel') deps.report({ tier: state.tier, reason: state.reason })
  return state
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
  // Windows has no native calls by design; only a platform that should have them is an error.
  if (report.tier === 'path' && process.platform === 'win32') return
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
    if (state.tier === 'kernel') console.info('[workspace-confinement] kernel tier')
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
