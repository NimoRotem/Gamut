/**
 * A place to watch the calls this module makes to storage, before each is
 * made. Node's own `fs` calls can be wrapped to count them or slow them down;
 * the calls here are native, or act on a bare descriptor, and cannot. The
 * perf suite registers here instead, so a route's cost on network storage is
 * counted the same way whichever kind of call does the work.
 *
 * The names are the ones the perf suite already uses for the `fs` call that
 * does the same job (`open`, `stat`, `readdir`, `handle.read`, …), so a budget
 * reads the same before and after a route moves onto this module.
 *
 * What is one call here is what is one call there. `fs.readFile(path)` opens,
 * reads and closes and is counted once; so a whole-file read here is counted
 * once, at its open, as `readFile`. The same for a folder listing (`readdir`),
 * a copy (`copyFile`) and "where does this path lead" (`realpath`): each is
 * named at the one call that reaches the storage, and the steps that follow on
 * the descriptor it returned are not counted again.
 */
export type StorageCall =
  | 'open'
  | 'readFile'
  | 'copyFile'
  | 'stat'
  | 'lstat'
  | 'readdir'
  | 'readlink'
  | 'realpath'
  | 'mkdir'
  | 'unlink'
  | 'rename'
  | 'handle.read'
  | 'handle.stat'
  | 'handle.readFile'
  | 'handle.write'
  | 'handle.sync'

/** Called before the call is made. A returned promise is waited for first: that is how a delay is simulated. */
export type StorageObserver = (call: StorageCall) => void | Promise<void>

let observer: StorageObserver | null = null

/** Watch every storage call this module makes from now on. Null stops watching. One observer at a time. */
export function observeStorageCalls(next: StorageObserver | null): void {
  observer = next
}

/**
 * Tell the observer a call is about to be made. Returns a promise only when
 * the observer wants the call held back, so with nobody watching (always, in
 * production) this costs one comparison and no extra turn of the event loop.
 */
export function noteStorageCall(call: StorageCall): void | Promise<void> {
  if (observer) return observer(call)
}

/** Bytes read from storage, reported after a read returns. */
export type ReadObserver = (bytes: number) => void

let readObserver: ReadObserver | null = null

export function observeBytesRead(next: ReadObserver | null): void {
  readObserver = next
}

export function noteBytesRead(bytes: number): void {
  readObserver?.(bytes)
}
