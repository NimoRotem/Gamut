import { notifyManager, type Query, type QueryClient, type QueryKey } from '@tanstack/react-query'

/** A live event can arrive after the server took the snapshot for an in-flight read. */
export async function invalidateSnapshot(client: QueryClient, queryKey: QueryKey) {
  // Invalidation alone joins the first read. In a hidden tab it also defers the
  // refetch, so an older response could clear the stale mark before the tab returns.
  await client.cancelQueries({ queryKey, fetchStatus: 'fetching' })
  await client.invalidateQueries({ queryKey })
}

/** Updating a few fields must preserve a pending refresh of the rest of the record. */
export function writeSnapshotPatch(client: QueryClient, query: Query, value: unknown) {
  const { dataUpdatedAt, isInvalidated } = query.state
  notifyManager.batch(() => {
    client.setQueryData(query.queryKey, value, { updatedAt: dataUpdatedAt })
    if (isInvalidated) query.invalidate()
  })
}

/** Feature reducers decide whether the event completely describes a safe update. */
export type SnapshotChange<T> = { action: 'patch'; value: T } | { action: 'ignore' } | { action: 'refetch' }
