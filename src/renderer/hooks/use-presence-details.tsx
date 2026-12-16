/**
 * What the current page adds to this tab's presence report (docs/presence.md,
 * "Details"): a page calls `usePresenceDetails({...})`, and the heartbeat at
 * the root sends it with the tab's location, at once when it changes and with
 * every renewal after. Readers of the agent get it on the person's entry.
 *
 * For slow state only: who is typing, a choice that shows to others. Every
 * change is a report, a write and a refetch by everyone reading the agent, so
 * high-rate data like a cursor's position must NOT go through here; cursors
 * have their own topic (`events:dashboard:pointer`).
 */
import { createContext, useContext, useEffect, useState, type ReactNode } from 'react'
import { presenceDetailsKey, presenceDetailsSchema, type PresenceDetails } from '@shared/lib/presence/presence-schema'

/** The details of the pages that set some, the last one to set them on top. */
export interface PresenceDetailsStore {
  get(): PresenceDetails | undefined
  set(owner: symbol, details: PresenceDetails): void
  clear(owner: symbol): void
  subscribe(listener: () => void): () => void
}

export function createPresenceDetailsStore(): PresenceDetailsStore {
  // A stack, not one value: a page that mounts over another (a dialog) takes
  // over, and the one below gets its details back when it closes.
  let owners: { owner: symbol; details: PresenceDetails }[] = []
  const listeners = new Set<() => void>()
  const changed = () => { for (const listener of listeners) listener() }
  return {
    get: () => owners.at(-1)?.details,
    set: (owner, details) => {
      owners = [...owners.filter(entry => entry.owner !== owner), { owner, details }]
      changed()
    },
    clear: (owner) => {
      const before = owners.length
      owners = owners.filter(entry => entry.owner !== owner)
      if (owners.length !== before) changed()
    },
    subscribe: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
}

const PresenceDetailsContext = createContext<PresenceDetailsStore | null>(null)

/** Mounted once at the root, around both the heartbeat and the pages. */
export function PresenceDetailsProvider({ children }: { children: ReactNode }) {
  const [store] = useState(createPresenceDetailsStore)
  return <PresenceDetailsContext.Provider value={store}>{children}</PresenceDetailsContext.Provider>
}

/** The root's store of details, for the heartbeat: null with no provider. */
export function usePresenceDetailsStore(): PresenceDetailsStore | null {
  return useContext(PresenceDetailsContext)
}

/**
 * Adds `details` to this tab's report while the calling component is mounted.
 * Null or undefined adds nothing. Details the server would refuse (more than
 * 16 keys, over 1 KB, a value that is not a short scalar) are left out with a
 * warning instead of being sent: the server refuses the whole report, which
 * would hide the person.
 */
export function usePresenceDetails(details: PresenceDetails | null | undefined): void {
  const store = useContext(PresenceDetailsContext)
  // Keyed by content, so a new object with the same values each render sends nothing.
  const key = details ? presenceDetailsKey(details) : null
  useEffect(() => {
    if (!store || !details) return
    const parsed = presenceDetailsSchema.safeParse(details)
    if (!parsed.success) {
      console.warn('Presence details left out: they do not fit the schema', parsed.error.issues)
      return
    }
    const owner = Symbol('presence-details')
    store.set(owner, parsed.data)
    return () => store.clear(owner)
    // `details` is fully described by `key`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [store, key])
}
