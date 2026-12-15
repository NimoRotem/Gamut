/**
 * For tests. Workspace file operations on macOS and Linux do not go through
 * Node's `fs`: they are native calls on held folders. A test that replaces
 * `fs` with a fake, or wraps one of its functions to count calls or make one
 * fail, would see none of them, and a fake filesystem has nothing for a
 * native call to open.
 *
 * Such a test says so with one of these, and runs on the path-based
 * operations instead: the ones Windows uses, which do go through `fs`. What
 * those tests pin is the code above `LocalFileOps` (what it does with an
 * error, how many times it asks), which is the same on both.
 */
import { afterEach, beforeEach } from 'vitest'
import { releaseAllHeldRootsForTests } from './held-roots'
import { forceWorkspaceConfinementTierForTests } from './tier'

/** Every test in this file (or `describe` block) reads and writes workspace files by path. */
export function workspaceFilesGoByPath(): void {
  beforeEach(() => forceWorkspaceConfinementTierForTests('path'))
  afterEach(() => forceWorkspaceConfinementTierForTests(null))
}

/** This one test reads and writes workspace files by path; `stopForcingWorkspaceFilesAfterEachTest` undoes it. */
export function workspaceFilesGoByPathInThisTest(): void {
  forceWorkspaceConfinementTierForTests('path')
}

/** Pairs with `workspaceFilesGoByPathInThisTest`: registered once per file, so a test that forgets cannot leak into the next. */
export function stopForcingWorkspaceFilesAfterEachTest(): void {
  afterEach(() => forceWorkspaceConfinementTierForTests(null))
}

/** Close every held workspace folder: for a test that counts open files. */
export function releaseHeldWorkspaceFolders(): void {
  releaseAllHeldRootsForTests()
}
