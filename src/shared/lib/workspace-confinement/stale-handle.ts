/**
 * ESTALE, "stale file handle": network storage's answer for a file or folder
 * that was replaced or removed by another machine after this one learned its
 * name. A workspace on network storage is written by the agent's machine
 * while this one reads it, so a file the agent just rewrote is known here,
 * for a few seconds, as the file it replaced.
 *
 * A call that names a path never shows this: the kernel looks the name up
 * afresh and makes the call again by itself. A confined operation cannot rely
 * on that. It opens a handle beneath the held root and then asks the handle,
 * and a handle opened only to be looked at is not checked with the storage
 * until it is asked. So the operation is made once more here, which is the
 * kernel's own remedy: the failed call marked the name stale, and the second
 * lookup finds what is there now.
 */
import * as os from 'os'

/**
 * True for ESTALE in either shape it arrives in. A native call's error names
 * it. Node has no name for the number, so its own calls (`fs.fstat`) fail
 * with `code: 'Unknown system error -116'` and only `errno` says what it was.
 */
export function isStaleHandle(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const { code, errno } = error as NodeJS.ErrnoException
  return code === 'ESTALE' || (typeof errno === 'number' && Math.abs(errno) === os.constants.errno.ESTALE)
}

let staleHandleSeen = false

/** Said once per process: enough to know a host's storage does this, without a line per read. */
function noteStaleHandle(): void {
  if (staleHandleSeen) return
  staleHandleSeen = true
  console.warn('[workspace-confinement] storage answered ESTALE (a file replaced by another machine); the operation was made once more')
}

/**
 * Run `run`, and once more if it fails with ESTALE. `run` must open everything
 * it uses itself, so the second run starts from fresh handles, and must be
 * safe to make twice. `mayRunAgain` is asked at the failure: false once `run`
 * has done something a second run would repeat (bytes of a source consumed,
 * an append made). A second ESTALE is thrown as it is.
 */
export async function onceMoreIfStale<T>(run: () => Promise<T>, mayRunAgain: () => boolean = () => true): Promise<T> {
  try {
    return await run()
  } catch (error) {
    if (!isStaleHandle(error) || !mayRunAgain()) throw error
    noteStaleHandle()
    return run()
  }
}
