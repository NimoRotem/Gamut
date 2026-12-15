/**
 * Wait for every one of `work` to finish, then fail with the first failure
 * there was, or answer with all the results.
 *
 * `Promise.all` gives up at the first failure and leaves the rest running.
 * That is wrong for work that shares a held folder: the caller closes the
 * folder on the way out, the operating system hands its number to the next
 * folder opened, and a call still waiting its turn then lands in that folder
 * instead. Anything run side by side on one descriptor is waited for here
 * before the descriptor is let go.
 */
export async function settleAll<T>(work: Iterable<Promise<T>>): Promise<T[]> {
  let failed = false
  let firstFailure: unknown
  const results = await Promise.all(
    Array.from(work, (one) =>
      one.catch((error: unknown) => {
        if (!failed) {
          failed = true
          firstFailure = error
        }
        return undefined as T
      }),
    ),
  )
  if (failed) throw firstFailure
  return results
}
